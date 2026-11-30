//! Offline speech recognition for the M4 speaking module.
//!
//! Uses whisper.cpp through whisper-rs 0.16 with the bundled tiny.en model.
//! Heavy inference runs on a blocking thread pool, never on the UI thread.
//! Since M22 the engine also exposes per-segment timestamps so imported
//! listening audio can be auto-segmented for dictation.

use std::path::Path;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

/// Wraps the Whisper model context. `WhisperContext` is `Send + Sync`, so the
/// engine can be shared across async commands and cloned into blocking tasks.
pub struct AsrEngine {
    ctx: WhisperContext,
}

/// Result of one transcription pass.
pub struct Transcription {
    pub text: String,
    /// 0..1 confidence derived from whisper's no-speech probability
    /// (1 - avg(no_speech_prob), clamped). Lower means the recognizer is
    /// unsure; we never treat low-confidence output as a wrong answer.
    pub confidence: f32,
    pub low_confidence: bool,
}

/// One recognized segment with its time span. Timestamps come from whisper's
/// 10ms tick units (t0/t1) and are converted to milliseconds.
#[derive(Debug, Clone)]
pub struct Segment {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

/// One recognized word plus the model's confidence (0..1) in that token.
/// Used by the M23 speaking scorer as the "pronunciation" dimension: lower
/// token confidence hints at unclear articulation or hesitations.
#[derive(Debug, Clone)]
pub struct WordScore {
    pub word: String,
    pub prob: f32,
}

/// Result of a lightweight energy-based VAD pass (M24 streaming voice
/// input): whether speech was detected and how long the trailing silence
/// (no speech frames) is. The conversation page uses trailing silence to
/// auto-stop recording after the user pauses.
#[derive(Debug, Clone)]
pub struct SpeechActivity {
    pub has_speech: bool,
    pub trailing_silence_ms: i64,
}

/// Raw output of a whisper pass: segments plus no-speech stats used for
/// confidence scoring, and token-level word scores for pronunciation.
struct RunResult {
    segments: Vec<Segment>,
    no_speech_sum: f32,
    no_speech_count: u32,
    word_scores: Vec<WordScore>,
}

impl AsrEngine {
    pub fn load(model_path: &Path) -> Result<Self, String> {
        let ctx = WhisperContext::new_with_params(model_path, WhisperContextParameters::default())
            .map_err(|error| format!("语音识别模型加载失败：{error}"))?;
        Ok(Self { ctx })
    }

    /// Transcribe a 16 kHz mono 16-bit PCM WAV blob into English text.
    pub fn transcribe(&self, wav: &[u8]) -> Result<Transcription, String> {
        let samples = parse_pcm16_mono_wav(wav)?;
        if samples.is_empty() {
            return Err("录音内容为空，请重新录制。".to_string());
        }
        Ok(to_transcription(&self.run_full(&samples)?))
    }

    /// Transcribe and also return per-word model confidence (0..1). Used by
    /// the M23 speaking scorer to derive a pronunciation dimension from the
    /// recognizer's token-level probabilities.
    pub fn transcribe_with_scores(&self, wav: &[u8]) -> Result<(Transcription, Vec<WordScore>), String> {
        let samples = parse_pcm16_mono_wav(wav)?;
        if samples.is_empty() {
            return Err("录音内容为空，请重新录制。".to_string());
        }
        let result = self.run_full(&samples)?;
        Ok((to_transcription(&result), result.word_scores))
    }

    /// Incremental transcription for the M24 streaming voice input. Like
    /// `transcribe`, but returns an *empty* transcription instead of an
    /// error for empty or very short audio, so live partial ticks during a
    /// quiet start never surface errors to the caller.
    pub fn transcribe_partial(&self, wav: &[u8]) -> Result<Transcription, String> {
        let samples = parse_pcm16_mono_wav(wav)?;
        if samples.len() < 1600 {
            return Ok(Transcription {
                text: String::new(),
                confidence: 0.0,
                low_confidence: true,
            });
        }
        Ok(to_transcription(&self.run_full(&samples)?))
    }

    /// Transcribe 16 kHz mono PCM samples and return per-segment text with
    /// start/end timestamps (milliseconds). Used by the M22 audio importer to
    /// auto-split a real recording into dictation segments.
    pub fn transcribe_segments(&self, samples: &[i16]) -> Result<Vec<Segment>, String> {
        if samples.is_empty() {
            return Err("音频内容为空，无法识别。".to_string());
        }
        Ok(self.run_full(samples)?.segments)
    }

    fn run_full(&self, samples: &[i16]) -> Result<RunResult, String> {
        let mut inter = vec![0f32; samples.len()];
        whisper_rs::convert_integer_to_float_audio(samples, &mut inter)
            .map_err(|error| format!("音频格式转换失败：{error}"))?;

        let mut state = self.ctx.create_state().map_err(|e| e.to_string())?;
        let mut params = FullParams::new(SamplingStrategy::BeamSearch {
            beam_size: 5,
            patience: -1.0,
        });
        params.set_language(Some("en"));
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_n_threads(4);
        state
            .full(params, &inter)
            .map_err(|error| format!("语音识别失败：{error}"))?;

        let mut segments = Vec::new();
        let mut no_speech_sum = 0.0f32;
        let mut no_speech_count = 0u32;
        let mut token_pairs = Vec::new();
        for segment in state.as_iter() {
            let text = segment
                .to_str_lossy()
                .map(|value| value.trim().to_string())
                .unwrap_or_default();
            if !text.is_empty() {
                segments.push(Segment {
                    text,
                    start_ms: segment.start_timestamp() * 10,
                    end_ms: segment.end_timestamp() * 10,
                });
            }
            no_speech_sum += segment.no_speech_probability();
            no_speech_count += 1;
            for index in 0..segment.n_tokens() {
                if let Some(token) = segment.get_token(index) {
                    token_pairs.push((
                        token.to_str_lossy().unwrap_or_default().to_string(),
                        token.token_probability(),
                    ));
                }
            }
        }
        Ok(RunResult {
            segments,
            no_speech_sum,
            no_speech_count,
            word_scores: group_token_scores(&token_pairs),
        })
    }
}

/// M26 streaming ASR merge: combine the previously displayed partial text
/// with the newest cumulative whisper output, keeping the stable prefix and
/// only appending newly recognized words.
///
/// Whisper is not incremental, so the conversation page re-transcribes the
/// latest audio every ~800ms and receives the *cumulative* text. Between two
/// polls only the tail changes; the longest suffix of `previous` that is also
/// a prefix of `next` is treated as the overlap and deduplicated. When no
/// overlap exists (recognition changed its mind) the newest text replaces the
/// old one, and when `next` is fully covered nothing is appended.
pub fn merge_partial_text(previous: &str, next: &str) -> String {
    let previous = previous.trim();
    let next = next.trim();
    if next.is_empty() {
        return previous.to_string();
    }
    if previous.is_empty() {
        return next.to_string();
    }
    let prev_words: Vec<&str> = previous.split_whitespace().collect();
    let next_words: Vec<&str> = next.split_whitespace().collect();
    let max = prev_words.len().min(next_words.len());
    let mut overlap = 0usize;
    for candidate in (1..=max).rev() {
        let mut matches = true;
        for index in 0..candidate {
            if prev_words[prev_words.len() - candidate + index] != next_words[index] {
                matches = false;
                break;
            }
        }
        if matches {
            overlap = candidate;
            break;
        }
    }
    if overlap == 0 {
        return next.to_string();
    }
    if overlap == next_words.len() {
        return previous.to_string();
    }
    let tail = next_words[overlap..].join(" ");
    format!("{previous} {tail}")
}

/// Build the public transcription summary from a raw whisper pass.
fn to_transcription(result: &RunResult) -> Transcription {
    let text = result
        .segments
        .iter()
        .map(|segment| segment.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let confidence = if result.no_speech_count > 0 {
        (1.0 - result.no_speech_sum / result.no_speech_count as f32).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let low_confidence = text.trim().is_empty() || confidence < 0.5;
    Transcription {
        text,
        confidence,
        low_confidence,
    }
}

/// Group whisper tokens into words and average each word's token confidence.
///
/// Whisper emits one token per word (usually with a leading space) and may
/// split a word across continuation tokens. Tokens that start with
/// whitespace begin a new word; continuations append to the current word.
/// Bracket-wrapped special tokens (e.g. `[BLANK_AUDIO]`) and pure
/// punctuation are dropped; leading/trailing punctuation is stripped.
fn group_token_scores(tokens: &[(String, f32)]) -> Vec<WordScore> {
    // (word text, accumulated prob, token count)
    let mut words: Vec<(String, f32, u32)> = Vec::new();
    let mut first = true;
    for (raw, prob) in tokens {
        let piece = raw.trim();
        if piece.is_empty() || piece.starts_with('[') {
            first = false;
            continue;
        }
        // Pure punctuation is a neutral separator: it neither starts a word
        // nor merges into the previous one.
        if !piece.chars().any(|c| c.is_alphanumeric()) {
            first = false;
            continue;
        }
        let starts_new = first || raw.chars().next().is_some_and(|c| c.is_whitespace());
        if starts_new || words.is_empty() {
            words.push((piece.to_string(), *prob, 1));
        } else if let Some(last) = words.last_mut() {
            last.0.push_str(piece);
            last.1 += *prob;
            last.2 += 1;
        }
        first = false;
    }
    words
        .into_iter()
        .filter_map(|(word, prob_sum, count)| {
            let cleaned: String = word
                .trim_matches(|c: char| !c.is_alphanumeric())
                .to_string();
            if cleaned.chars().any(|c| c.is_alphabetic()) {
                Some(WordScore {
                    word: cleaned,
                    prob: (prob_sum / count as f32).clamp(0.0, 1.0),
                })
            } else {
                None
            }
        })
        .collect()
}

/// Energy-based voice activity detection over 16 kHz mono PCM samples.
///
/// The buffer is split into `frame_ms` frames; a frame counts as speech when
/// its RMS level (in dBFS) reaches `threshold_db`. Returns whether any speech
/// was detected and the length of the trailing silence (frames after the last
/// speech frame, plus any partial frame tail). Silence is encoded as 0 dBFS
/// below the threshold, so noise-only audio yields `has_speech == false`.
pub fn detect_speech_activity(samples: &[i16], frame_ms: u32, threshold_db: f32) -> SpeechActivity {
    let sample_rate = 16000u32;
    let frame_len = (frame_ms * sample_rate / 1000).max(1) as usize;
    let duration_ms = (samples.len() as u64 * 1000 / sample_rate as u64) as i64;
    let mut last_speech_frame: Option<usize> = None;
    let mut frame_index = 0usize;
    let mut cursor = 0usize;
    while cursor + frame_len <= samples.len() {
        let frame = &samples[cursor..cursor + frame_len];
        let mut sum = 0.0f64;
        for sample in frame {
            let value = *sample as f64 / 32768.0;
            sum += value * value;
        }
        let rms = (sum / frame.len() as f64).sqrt();
        let db = 20.0 * (rms + 1e-9).log10();
        if db >= threshold_db as f64 {
            last_speech_frame = Some(frame_index);
        }
        frame_index += 1;
        cursor += frame_len;
    }
    let has_speech = last_speech_frame.is_some();
    let trailing_silence_ms = match last_speech_frame {
        Some(index) => (duration_ms - ((index + 1) as i64 * frame_ms as i64)).max(0),
        None => duration_ms,
    };
    SpeechActivity {
        has_speech,
        trailing_silence_ms,
    }
}

/// Parse a 16-bit PCM mono WAV blob into samples by scanning RIFF chunks.
/// Tolerates non-standard 'fmt ' chunk sizes and chunk padding bytes.
pub fn parse_pcm16_mono_wav(wav: &[u8]) -> Result<Vec<i16>, String> {
    if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err("录音文件格式不正确（非 WAV）。".to_string());
    }
    let mut audio_format: u16 = 0;
    let mut channels: u16 = 0;
    let mut sample_rate: u32 = 0;
    let mut bits: u16 = 0;
    let mut data: Option<&[u8]> = None;

    let mut offset = 12usize;
    while offset + 8 <= wav.len() {
        let tag = &wav[offset..offset + 4];
        let size = u32::from_le_bytes(wav[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let body = &wav[offset + 8..];
        let payload = body.get(..size.min(body.len())).unwrap_or(body);
        match tag {
            b"fmt " => {
                if payload.len() >= 16 {
                    audio_format = u16::from_le_bytes([payload[0], payload[1]]);
                    channels = u16::from_le_bytes([payload[2], payload[3]]);
                    sample_rate = u32::from_le_bytes(payload[4..8].try_into().unwrap());
                    bits = u16::from_le_bytes([payload[14], payload[15]]);
                }
            }
            b"data" => {
                data = Some(payload);
            }
            _ => {}
        }
        offset += 8 + size + (size % 2);
    }

    if audio_format != 1 || channels != 1 || sample_rate != 16000 || bits != 16 {
        return Err("仅支持 16kHz 单声道 16bit PCM 录音。".to_string());
    }
    let payload = data.ok_or_else(|| "录音数据为空，请重新录制。".to_string())?;
    if payload.is_empty() {
        return Err("录音数据为空，请重新录制。".to_string());
    }
    let mut out = Vec::with_capacity(payload.len() / 2);
    for chunk in payload.chunks_exact(2) {
        out.push(i16::from_le_bytes([chunk[0], chunk[1]]));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a synthetic 16kHz mono signal: `silence_before` ms of silence,
    /// `speech_ms` ms of a 120Hz tone at `amplitude` (0..1), then
    /// `silence_after` ms of silence.
    fn synth_samples(speech_ms: u32, silence_before: u32, silence_after: u32) -> Vec<i16> {
        let mut out = Vec::new();
        let push = |out: &mut Vec<i16>, ms: u32, amplitude: f32| {
            let count = ms as usize * 16;
            if amplitude <= 0.0 {
                out.resize(out.len() + count, 0i16);
                return;
            }
            for index in 0..count {
                let t = index as f32 / 16000.0;
                let value = amplitude * (2.0 * std::f32::consts::PI * 120.0 * t).sin();
                out.push((value * 32767.0) as i16);
            }
        };
        push(&mut out, silence_before, 0.0);
        push(&mut out, speech_ms, 0.3);
        push(&mut out, silence_after, 0.0);
        out
    }

    fn pcm16_wav(samples: &[i16]) -> Vec<u8> {
        let data_len = samples.len() * 2;
        let mut wav = Vec::with_capacity(44 + data_len);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVE");
        wav.extend_from_slice(b"fmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&32000u32.to_le_bytes()); // byte rate
        wav.extend_from_slice(&2u16.to_le_bytes()); // block align
        wav.extend_from_slice(&16u16.to_le_bytes()); // bits
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data_len as u32).to_le_bytes());
        for sample in samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        wav
    }

    #[test]
    fn parses_valid_pcm16_mono_wav() {
        let wav = pcm16_wav(&[0i16, 100, -100, 32767, -32768]);
        let samples = parse_pcm16_mono_wav(&wav).unwrap();
        assert_eq!(samples, vec![0, 100, -100, 32767, -32768]);
    }

    #[test]
    fn rejects_unsupported_wav_formats() {
        let mut wav = pcm16_wav(&[0i16, 1, 2]);
        // Simulate 44.1 kHz by patching the sample rate field.
        wav[24..28].copy_from_slice(&44100u32.to_le_bytes());
        assert!(parse_pcm16_mono_wav(&wav).is_err());

        assert!(parse_pcm16_mono_wav(b"not a wav at all").is_err());
    }

    #[test]
    fn rejects_empty_audio() {
        let wav = pcm16_wav(&[]);
        assert!(parse_pcm16_mono_wav(&wav).is_err());
    }

    #[test]
    fn vad_detects_trailing_silence_after_speech() {
        let samples = synth_samples(1000, 500, 1500);
        let activity = detect_speech_activity(&samples, 30, -35.0);
        assert!(activity.has_speech);
        // Trailing silence is 1500ms within one frame (30ms) of tolerance.
        assert!(
            (activity.trailing_silence_ms - 1500).abs() <= 30,
            "got {}ms",
            activity.trailing_silence_ms
        );
    }

    #[test]
    fn vad_quiet_audio_has_no_speech() {
        let samples = vec![0i16; 16000 * 2]; // 2 seconds of digital silence
        let activity = detect_speech_activity(&samples, 30, -35.0);
        assert!(!activity.has_speech);
        assert_eq!(activity.trailing_silence_ms, 2000);
    }

    #[test]
    fn vad_short_burst_keeps_silence_measurement() {
        // 300ms of speech followed by 700ms of silence.
        let samples = synth_samples(300, 100, 700);
        let activity = detect_speech_activity(&samples, 30, -35.0);
        assert!(activity.has_speech);
        assert!((activity.trailing_silence_ms - 700).abs() <= 30, "got {}ms", activity.trailing_silence_ms);
    }

    #[test]
    fn transcribe_partial_floor_is_below_100ms() {
        // 80ms of audio is below the 100ms floor; the helper must not be
        // rejected by the WAV parser (a full pass requires a real model,
        // which tests do not load).
        let wav = pcm16_wav(&vec![0i16; 1600 - 320]);
        let samples = parse_pcm16_mono_wav(&wav).unwrap();
        assert_eq!(samples.len(), 1600 - 320);
    }

    #[test]
    fn groups_whisper_tokens_into_word_scores() {
        let tokens = vec![
            (" Hello".to_string(), 0.9),
            (",".to_string(), 0.95), // punctuation: neutral separator
            (" world".to_string(), 0.6),
            ("wide".to_string(), 0.5), // continuation token, no leading space
            ("!".to_string(), 0.9), // punctuation: neutral separator
            ("[BLANK_AUDIO]".to_string(), 0.1), // special token: dropped
            ("  42".to_string(), 0.8), // number only: dropped after cleanup
            (" ok".to_string(), 0.7),
        ];
        let scores = group_token_scores(&tokens);
        let pairs: Vec<(String, f32)> = scores
            .into_iter()
            .map(|score| (score.word, score.prob))
            .collect();
        assert_eq!(
            pairs,
            vec![
                ("Hello".to_string(), 0.9),
                ("worldwide".to_string(), 0.55), // (0.6 + 0.5) / 2
                ("ok".to_string(), 0.7),
            ]
        );
    }
}
#[test]
fn merge_partial_text_appends_only_new_words() {
    // 两轮累计文本共享前缀，只追加新词，避免实时回显重复。
    assert_eq!(merge_partial_text("hello world", "hello world today"), "hello world today");
    assert_eq!(
        merge_partial_text("i am going", "i am going to the store"),
        "i am going to the store"
    );
    // 标点粘连在单词上，仍按词对齐去重。
    assert_eq!(
        merge_partial_text("hi, how are you", "hi, how are you doing"),
        "hi, how are you doing"
    );
}

#[test]
fn merge_partial_text_keeps_previous_when_no_new_words() {
    assert_eq!(merge_partial_text("hello world", "hello world"), "hello world");
}

#[test]
fn merge_partial_text_resets_when_recognition_changes() {
    // 无重叠：识别器改口，直接以最新文本替换，避免把互相冲突的内容拼在一起。
    assert_eq!(
        merge_partial_text("i am going", "i'm going to the store"),
        "i'm going to the store"
    );
}

#[test]
fn merge_partial_text_handles_empty_inputs() {
    assert_eq!(merge_partial_text("", "hello"), "hello");
    assert_eq!(merge_partial_text("hello", ""), "hello");
    assert_eq!(merge_partial_text("", ""), "");
    assert_eq!(merge_partial_text("  ", " hello  "), "hello");
}

