//! Real listening audio import (M22).
//!
//! Decodes common containers (MP3 / M4A / WAV / FLAC / OGG), downmixes to
//! mono and resamples to 16 kHz 16-bit PCM so the offline Whisper engine can
//! transcribe it. The original file itself is preserved for playback; only the
//! decoded samples are fed to ASR.

use std::path::Path;
use symphonia::core::codecs::audio::{AudioCodecParameters, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
use symphonia::core::meta::MetadataOptions;

/// Decoded audio normalized to 16 kHz mono 16-bit PCM.
pub struct DecodedAudio {
    pub samples: Vec<i16>,
    /// Duration of the original audio in milliseconds (used for playback UI).
    pub duration_ms: i64,
}

/// Decode any supported audio file and normalize it to 16 kHz mono PCM16.
pub fn decode_to_pcm16_mono(path: &Path) -> Result<DecodedAudio, String> {
    let file = std::fs::File::open(path).map_err(|error| format!("无法打开音频文件：{error}"))?;
    let mss = MediaSourceStream::new(Box::new(file), MediaSourceStreamOptions::default());

    let mut format = symphonia::default::get_probe()
        .probe(
            &Hint::new(),
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|error| format!("无法解析音频格式：{error}"))?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| "音频文件没有可解码的音轨。".to_string())?;
    let track_id = track.id;
    let params: AudioCodecParameters = track
        .codec_params
        .as_ref()
        .and_then(|codec_params| codec_params.audio())
        .cloned()
        .ok_or_else(|| "音频文件没有可解码的音轨。".to_string())?;
    let sample_rate = params.sample_rate.unwrap_or(16000);
    let channels = params
        .channels
        .as_ref()
        .map(|channels| channels.count())
        .unwrap_or(1);
    if sample_rate == 0 || channels == 0 {
        return Err("音频文件缺少有效的采样率或声道信息。".to_string());
    }

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&params, &AudioDecoderOptions::default())
        .map_err(|error| format!("无法创建音频解码器：{error}"))?;

    let mut interleaved: Vec<f32> = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            Err(error) => return Err(format!("读取音频数据失败：{error}")),
        };
        if packet.track_id != track_id {
            continue;
        }
        match decoder.decode(&packet) {
            Ok(decoded) => {
                decoded.copy_to_vec_interleaved(&mut interleaved);
            }
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(error) => return Err(format!("解码音频数据失败：{error}")),
        }
    }

    if interleaved.is_empty() {
        return Err("音频内容为空，无法导入。".to_string());
    }

    let frame_count = interleaved.len() / channels;
    let duration_ms = (frame_count as u64 * 1000 / sample_rate as u64) as i64;

    let mono = downmix_to_mono(&interleaved, channels);
    let samples = resample_to_16k(&mono, sample_rate);
    if samples.is_empty() {
        return Err("音频内容为空，无法导入。".to_string());
    }
    Ok(DecodedAudio {
        samples,
        duration_ms,
    })
}

/// Average interleaved channels into a single mono f32 stream.
fn downmix_to_mono(interleaved: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return interleaved.to_vec();
    }
    let mut mono = Vec::with_capacity(interleaved.len() / channels);
    for frame in interleaved.chunks_exact(channels) {
        let sum: f32 = frame.iter().sum();
        mono.push(sum / channels as f32);
    }
    mono
}

/// Resample mono f32 audio to 16 kHz with linear interpolation. Uniform
/// resampling preserves the original timeline, so Whisper timestamps obtained
/// on the 16 kHz signal map 1:1 back to the source recording.
fn resample_to_16k(mono: &[f32], source_rate: u32) -> Vec<i16> {
    if mono.is_empty() || source_rate == 0 {
        return Vec::new();
    }
    if source_rate == 16000 {
        return mono.iter().map(|&sample| to_i16(sample)).collect();
    }
    let ratio = source_rate as f64 / 16000.0;
    let target_len = ((mono.len() as f64) / ratio).ceil() as usize;
    let mut out = Vec::with_capacity(target_len);
    for index in 0..target_len {
        let position = index as f64 * ratio;
        let low = position.floor() as usize;
        let frac = (position - low as f64) as f32;
        let a = mono[low];
        let b = mono.get(low + 1).copied().unwrap_or(a);
        out.push(to_i16(a + (b - a) * frac));
    }
    out
}

fn to_i16(sample: f32) -> i16 {
    (sample * 32767.0).clamp(-32768.0, 32767.0) as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downmix_stereo_to_mono() {
        let interleaved = vec![0.0, 1.0, 0.5, 0.25, -0.5, 0.5];
        let mono = downmix_to_mono(&interleaved, 2);
        assert_eq!(mono, vec![0.5, 0.375, 0.0]);
    }

    #[test]
    fn resample_passthrough_at_16k() {
        let samples = vec![0.0f32, 0.5, -0.5];
        let out = resample_to_16k(&samples, 16000);
        assert_eq!(out, vec![0, 16383, -16383]);
    }

    #[test]
    fn resample_half_rate_doubles_length() {
        // 8 kHz input with a simple ramp: each 8k sample maps to ~2 target
        // samples, preserving the ramp direction.
        let input = vec![0.0f32, 0.25, 0.5, 0.75, 1.0];
        let out = resample_to_16k(&input, 8000);
        assert!(out.len() >= input.len() * 2 - 2);
        // First target sample equals the first source sample; values stay within range.
        assert_eq!(out[0], 0);
        assert!(out.iter().all(|&sample| sample > -1000 && sample <= 32767));
    }
}
