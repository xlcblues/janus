//! Phoneme-level pronunciation analysis for the M27 speaking scorer.
//!
//! Whisper has no native phoneme timestamps, so this module provides an
//! honest, offline phoneme layer on top of the existing word-level scores:
//!
//! 1. A compact CMUdict-style ARPABET dictionary (with stress digits) for the
//!    common English words used in speaking practice;
//! 2. A letter-to-sound heuristic fallback for words not in the dictionary,
//!    always flagged as `approx` so the UI never presents guessed phonemes
//!    as real dictionary data;
//! 3. Per-phoneme feedback (symbol, word, stress, confidence, weak flag)
//!    derived by mapping each correctly-read word's recognizer confidence
//!    onto its phonemes.
//!
//! Stress comes from the dictionary (0 = unstressed, 1 = primary,
//! 2 = secondary). Real pitch / intonation cannot be measured offline with
//! whisper, so the "prosody" support is limited to stress hints from the
//! dictionary; we never fabricate intonation contours.

/// One ARPABET phoneme with its CMUdict-style stress digit.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Phoneme {
    pub symbol: &'static str,
    /// 0 = unstressed, 1 = primary stress, 2 = secondary stress.
    pub stress: i32,
}

/// The phoneme expansion of one expected word.
#[derive(Debug, Clone)]
pub struct WordPhonemes {
    pub word: String,
    pub phonemes: Vec<Phoneme>,
    /// True when the expansion came from heuristic letter-to-sound rules
    /// rather than a real dictionary entry; the UI shows it as approximate.
    pub approx: bool,
}

/// Serializable per-phoneme feedback sent to the frontend.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PhonemeFeedback {
    /// ARPABET symbol, e.g. "TH".
    pub phoneme: String,
    /// The word this phoneme belongs to.
    pub word: String,
    pub stress: i32,
    /// 0..1 recognizer confidence mapped from the parent word.
    pub confidence: f64,
    /// True when confidence is below the weak threshold (0.7).
    pub weak: bool,
    /// True when the phoneme expansion is heuristic (not a dictionary entry).
    pub approx: bool,
}

/// Aggregate view of one weak phoneme across speaking attempts.
#[derive(Debug, Clone, serde::Serialize)]
pub struct WeakPhoneme {
    pub phoneme: String,
    pub word: String,
    pub attempts: i64,
    pub avg_confidence: f64,
}

/// Threshold below which a phoneme is flagged as "weak" for practice.
pub const WEAK_PHONEME_THRESHOLD: f64 = 0.7;

/// Look up the ARPABET expansion of an English word. Returns a dictionary
/// entry when available, otherwise the heuristic letter-to-sound expansion
/// flagged as approximate. The word is normalized to lowercase letters only.
pub fn word_to_phonemes(word: &str) -> WordPhonemes {
    let normalized: String = word
        .chars()
        .filter(|c| c.is_ascii_alphabetic())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if let Some((_, entry)) = DICTIONARY
        .iter()
        .find(|(key, _)| *key == normalized.as_str())
    {
        let phonemes = entry
            .split_whitespace()
            .filter_map(parse_arpabet)
            .collect::<Vec<_>>();
        return WordPhonemes {
            word: normalized,
            phonemes,
            approx: false,
        };
    }
    WordPhonemes {
        word: normalized.clone(),
        phonemes: heuristic_phonemes(&normalized),
        approx: true,
    }
}

/// Expand a list of expected tokens into phonemes. Empty/non-alpha tokens
/// yield an empty expansion.
pub fn expand_tokens(tokens: &[String]) -> Vec<WordPhonemes> {
    tokens.iter().map(|token| word_to_phonemes(token)).collect()
}

/// Parse one ARPABET token like "EH1" or "K" into (symbol, stress).
fn parse_arpabet(token: &'static str) -> Option<Phoneme> {
    if token.is_empty() {
        return None;
    }
    let bytes = token.as_bytes();
    let last = *bytes.last()?;
    if last.is_ascii_digit() {
        let stress = (last - b'0') as i32;
        let symbol = &token[..token.len() - 1];
        if symbol.is_empty() {
            return None;
        }
        Some(Phoneme { symbol, stress })
    } else {
        Some(Phoneme { symbol: token, stress: 0 })
    }
}

/// Letter-to-sound fallback for words absent from the dictionary. The rules
/// are deliberately simple: digraphs first, then single letters; vowels get
/// stress 0 because guessing lexical stress is unreliable. Output is always
/// presented as `approx` by the caller.
fn heuristic_phonemes(word: &str) -> Vec<Phoneme> {
    let chars: Vec<char> = word.chars().collect();
    let n = chars.len();
    let mut out: Vec<Phoneme> = Vec::new();
    let mut i = 0usize;
    let mut prev_sound = '\0';

    while i < n {
        let c = chars[i];
        let two = if i + 1 < n {
            format!("{}{}", chars[i], chars[i + 1])
        } else {
            String::new()
        };
        let three = if i + 2 < n {
            format!("{}{}{}", chars[i], chars[i + 1], chars[i + 2])
        } else {
            String::new()
        };
        let four = if i + 3 < n {
            format!("{}{}{}{}", chars[i], chars[i + 1], chars[i + 2], chars[i + 3])
        } else {
            String::new()
        };
        let is_vowel = |ch: char| matches!(ch, 'a' | 'e' | 'i' | 'o' | 'u' | 'y');
        let is_consonant = |ch: char| ch.is_ascii_alphabetic() && !is_vowel(ch);

        let mut advance = 1usize;
        let mut sound: Option<&'static str> = None;

        // --- multi-letter clusters ---------------------------------------
        if three == "igh" {
            sound = Some("AY");
            advance = 3;
        } else if four == "tion" {
            sound = Some("SH");
            out.push(Phoneme { symbol: "AH", stress: 0 });
            out.push(Phoneme { symbol: "N", stress: 0 });
            advance = 4;
        } else if four == "ture" {
            sound = Some("CH");
            out.push(Phoneme { symbol: "ER", stress: 0 });
            advance = 4;
        } else if three == "tch" {
            sound = Some("CH");
            advance = 3;
        } else if three == "dge" {
            sound = Some("JH");
            advance = 3;
        } else if three == "the" && i + 3 == n {
            // final "the" (e.g. "breathe") -> DH
            sound = Some("DH");
            advance = 3;
        } else if three == "thr" {
            sound = Some("TH");
            out.push(Phoneme { symbol: "R", stress: 0 });
            advance = 3;
        } else if two == "th" {
            // Initial TH in common function words is voiced (DH); elsewhere
            // unvoiced (TH). This is a rough rule for unknown words only.
            let voiced = i == 0 && matches!(word, "the" | "this" | "that" | "these" | "those" | "they" | "them" | "then" | "than" | "there" | "their" | "though" | "thus");
            sound = Some(if voiced { "DH" } else { "TH" });
            advance = 2;
        } else if two == "sh" {
            sound = Some("SH");
            advance = 2;
        } else if two == "ch" {
            sound = Some("CH");
            advance = 2;
        } else if two == "ph" {
            sound = Some("F");
            advance = 2;
        } else if two == "wh" {
            sound = Some("W");
            advance = 2;
        } else if two == "ck" {
            sound = Some("K");
            advance = 2;
        } else if two == "ng" && i + 2 == n {
            sound = Some("NG");
            advance = 2;
        } else if two == "kn" && i == 0 {
            sound = Some("N");
            advance = 2;
        } else if two == "wr" && i == 0 {
            sound = Some("R");
            advance = 2;
        } else if two == "qu" {
            sound = Some("K");
            out.push(Phoneme { symbol: "W", stress: 0 });
            advance = 2;
        } else if two == "gh" {
            // silent
            advance = 2;
        } else if two == "ee" {
            sound = Some("IY");
            advance = 2;
        } else if two == "ea" {
            sound = Some("IY");
            advance = 2;
        } else if two == "oo" {
            sound = Some("UW");
            advance = 2;
        } else if two == "oa" {
            sound = Some("OW");
            advance = 2;
        } else if two == "oi" || two == "oy" {
            sound = Some("OY");
            advance = 2;
        } else if two == "ou" {
            sound = Some("AW");
            advance = 2;
        } else if two == "ow" {
            sound = Some("OW");
            advance = 2;
        } else if two == "ai" || two == "ay" {
            sound = Some("EY");
            advance = 2;
        } else if two == "ei" {
            sound = Some("EY");
            advance = 2;
        } else if two == "au" || two == "aw" {
            sound = Some("AO");
            advance = 2;
        } else if two == "ar" {
            sound = Some("AA");
            out.push(Phoneme { symbol: "R", stress: 0 });
            advance = 2;
        } else if two == "or" {
            sound = Some("AO");
            out.push(Phoneme { symbol: "R", stress: 0 });
            advance = 2;
        } else if two == "er" || two == "ir" || two == "ur" {
            sound = Some("ER");
            advance = 2;
        } else if two == "al" && i + 2 == n {
            sound = Some("AO");
            out.push(Phoneme { symbol: "L", stress: 0 });
            advance = 2;
        } else if two == "ue" || two == "ew" {
            sound = Some("UW");
            advance = 2;
        } else if two == "ie" {
            sound = Some("IY");
            advance = 2;
        }

        if sound.is_some() {
            out.push(Phoneme { symbol: sound.unwrap(), stress: 0 });
            i += advance;
            continue;
        }

        // --- single letters ----------------------------------------------
        // Magic-e: vowel + one consonant + silent final e lengthens the
        // vowel (a_e -> EY, i_e -> AY, o_e -> OW, u_e -> UW, e_e -> IY).
        let magic_e = i + 3 == n && is_consonant(chars[i + 1]) && chars[i + 2] == 'e';
        if c == 'a' {
            sound = Some(if magic_e { "EY" } else { "AE" });
        } else if c == 'e' {
            if i + 1 == n {
                // silent final e
                i += 1;
                continue;
            }
            sound = Some(if magic_e { "IY" } else { "EH" });
        } else if c == 'i' {
            sound = Some(if magic_e { "AY" } else { "IH" });
        } else if c == 'o' {
            sound = Some(if magic_e { "OW" } else { "AA" });
        } else if c == 'u' {
            sound = Some(if magic_e { "UW" } else { "AH" });
        } else if c == 'y' {
            if i + 1 < n && is_vowel(chars[i + 1]) {
                sound = Some("Y");
            } else if i + 1 == n && n > 1 {
                sound = Some("IY");
            } else {
                sound = Some("IH");
            }
        } else if c == 'c' {
            let next = if i + 1 < n { chars[i + 1] } else { '\0' };
            sound = Some(if next == 'e' || next == 'i' || next == 'y' { "S" } else { "K" });
        } else if c == 'g' {
            let next = if i + 1 < n { chars[i + 1] } else { '\0' };
            sound = Some(if next == 'e' || next == 'i' || next == 'y' { "JH" } else { "G" });
        } else if c == 'x' {
            sound = Some("K");
            out.push(Phoneme { symbol: "S", stress: 0 });
        } else if c == 'h' {
            sound = Some("HH");
        } else {
            let single = match c {
                'b' => "B",
                'd' => "D",
                'f' => "F",
                'j' => "JH",
                'k' => "K",
                'l' => "L",
                'm' => "M",
                'n' => "N",
                'p' => "P",
                'q' => "K",
                'r' => "R",
                's' => "S",
                't' => "T",
                'v' => "V",
                'w' => "W",
                'z' => "Z",
                _ => "",
            };
            if !single.is_empty() {
                // de-duplicate doubled consonants (bb, dd, ...)
                if prev_sound == single.chars().next().unwrap_or('\0') {
                    i += 1;
                    continue;
                }
                sound = Some(single);
            }
        }

        if let Some(s) = sound {
            out.push(Phoneme { symbol: s, stress: 0 });
            prev_sound = s.chars().next().unwrap_or('\0');
        }
        i += advance;
    }

    out
}

/// Compact CMUdict-style dictionary: lowercase word -> ARPABET with stress
/// digits. Covers the seed listening/speaking clips plus the most common
/// English words; anything else falls back to the heuristic above.
const DICTIONARY: &[(&str, &str)] = &[
    ("a", "AH0"), ("about", "AH0 B AW1 T"), ("after", "AE1 F T ER0"),
    ("again", "AH0 G EH1 N"), ("all", "AO1 L"), ("also", "AO1 L S OW0"),
    ("always", "AO1 L W EY0 Z"), ("am", "AE1 M"), ("an", "AE1 N"),
    ("and", "AE1 N D"), ("another", "AH0 N AH1 DH ER0"),
    ("answer", "AE1 N S ER0"), ("any", "EH1 N IY0"), ("are", "AA1 R"),
    ("as", "AE1 Z"), ("ask", "AE1 S K"), ("at", "AE1 T"),
    ("back", "B AE1 K"), ("be", "B IY1"), ("because", "B IH0 K AO1 Z"),
    ("before", "B IH0 F AO1 R"), ("begin", "B IH0 G IH1 N"),
    ("better", "B EH1 T ER0"), ("between", "B IH0 T W IY1 N"),
    ("book", "B UH1 K"), ("both", "B OW1 TH"), ("bring", "B R IH1 NG"),
    ("but", "B AH1 T"), ("buy", "B AY1"), ("by", "B AY1"),
    ("can", "K AE1 N"), ("car", "K AA1 R"), ("change", "CH EY1 N JH"),
    ("child", "CH AY1 L D"), ("children", "CH IH1 L D R AH0 N"),
    ("city", "S IH1 T IY0"), ("class", "K L AE1 S"), ("close", "K L OW1 Z"),
    ("closer", "K L OW1 Z ER0"), ("come", "K AH1 M"), ("could", "K UH1 D"),
    ("counts", "K AW1 N T S"), ("day", "D EY1"), ("decide", "D IH0 S AY1 D"),
    ("depend", "D IH0 P EH1 N D"), ("depends", "D IH0 P EH1 N D Z"),
    ("do", "D UW1"), ("does", "D AH1 Z"), ("done", "D AH1 N"),
    ("don't", "D OW1 N T"), ("door", "D AO1 R"), ("down", "D AW1 N"),
    ("drink", "D R IH1 NG K"), ("each", "IY1 CH"), ("eat", "IY1 T"),
    ("end", "EH1 N D"), ("even", "IY1 V AH0 N"), ("every", "EH1 V ER0 IY0"),
    ("family", "F AE1 M AH0 L IY0"), ("feel", "F IY1 L"), ("find", "F AY1 N D"),
    ("finish", "F IH1 N IH0 SH"), ("food", "F UW1 D"), ("for", "F AO1 R"),
    ("forget", "F ER0 G EH1 T"), ("friend", "F R EH1 N D"), ("from", "F R AH1 M"),
    ("get", "G EH1 T"), ("give", "G IH1 V"), ("giving", "G IH1 V IH0 NG"),
    ("go", "G OW1"), ("good", "G UH1 D"), ("great", "G R EY1 T"),
    ("hand", "HH AE1 N D"), ("has", "HH AE1 Z"), ("have", "HH AE1 V"),
    ("he", "HH IY1"), ("hear", "HH IH1 R"), ("help", "HH EH1 L P"),
    ("her", "HH ER1"), ("here", "HH IH1 R"), ("his", "HH IH1 Z"),
    ("home", "HH OW1 M"), ("hope", "HH OW1 P"), ("hour", "AW1 ER0"),
    ("house", "HH AW1 S"), ("how", "HH AW1"), ("hurry", "HH ER1 IY0"),
    ("i", "AY1"), ("if", "IH1 F"), ("in", "IH1 N"), ("into", "IH1 N T UW0"),
    ("is", "IH1 Z"), ("it", "IH1 T"), ("it's", "IH1 T S"),
    ("job", "JH AA1 B"), ("just", "JH AH1 S T"), ("keep", "K IY1 P"),
    ("know", "N OW1"), ("learn", "L ER1 N"), ("lesson", "L EH1 S AH0 N"),
    ("let", "L EH1 T"), ("like", "L AY1 K"), ("listen", "L IH1 S AH0 N"),
    ("live", "L IH1 V"), ("long", "L AO1 NG"), ("look", "L UH1 K"),
    ("lot", "L AA1 T"), ("love", "L AH1 V"), ("make", "M EY1 K"),
    ("makes", "M EY1 K S"), ("man", "M AE1 N"), ("many", "M EH1 N IY0"),
    ("me", "M IY1"), ("meet", "M IY1 T"), ("mind", "M AY1 N D"),
    ("minute", "M IH1 N AH0 T"), ("money", "M AH1 N IY0"), ("month", "M AH1 N TH"),
    ("more", "M AO1 R"), ("morning", "M AO1 R N IH0 NG"), ("most", "M OW1 S T"),
    ("much", "M AH1 CH"), ("my", "M AY1"), ("need", "N IY1 D"),
    ("never", "N EH1 V ER0"), ("new", "N UW1"), ("night", "N AY1 T"),
    ("no", "N OW1"), ("not", "N AA1 T"), ("now", "N AW1"),
    ("of", "AH1 V"), ("off", "AO1 F"), ("often", "AO1 F AH0 N"),
    ("on", "AA1 N"), ("one", "W AH1 N"), ("only", "OW1 N L IY0"),
    ("open", "OW1 P AH0 N"), ("or", "AO1 R"), ("other", "AH1 DH ER0"),
    ("our", "AW1 ER0"), ("out", "AW1 T"), ("over", "OW1 V ER0"),
    ("page", "P EY1 JH"), ("paper", "P EY1 P ER0"), ("people", "P IY1 P AH0 L"),
    ("perfect", "P ER1 F IH0 K T"), ("perfection", "P ER0 F EH1 K SH AH0 N"),
    ("person", "P ER1 S AH0 N"), ("phone", "F OW1 N"), ("place", "P L EY1 S"),
    ("plane", "P L EY1 N"), ("plate", "P L EY1 T"), ("play", "P L EY1"),
    ("please", "P L IY1 Z"), ("practice", "P R AE1 K T IH0 S"),
    ("problem", "P R AA1 B L AH0 M"), ("progress", "P R AA1 G R EH0 S"),
    ("question", "K W EH1 S CH AH0 N"), ("read", "R IY1 D"), ("really", "R IH1 L IY0"),
    ("remember", "R IH0 M EH1 M B ER0"), ("right", "R AY1 T"),
    ("room", "R UW1 M"), ("run", "R AH1 N"), ("running", "R AH1 N IH0 NG"),
    ("same", "S EY1 M"), ("say", "S EY1"), ("school", "S K UW1 L"),
    ("see", "S IY1"), ("sell", "S EH1 L"), ("sense", "S EH1 N S"),
    ("sentence", "S EH1 N T AH0 N S"), ("she", "SH IY1"), ("simple", "S IH1 M P AH0 L"),
    ("since", "S IH1 N S"), ("sit", "S IH1 T"), ("sleep", "S L IY1 P"),
    ("small", "S M AO1 L"), ("so", "S OW1"), ("some", "S AH1 M"),
    ("sometimes", "S AH1 M T AY0 M Z"), ("sooner", "S UW1 N ER0"),
    ("sound", "S AW1 N D"), ("sounds", "S AW1 N D Z"), ("speak", "S P IY1 K"),
    ("specific", "S P AH0 S IH1 F IH0 K"), ("stand", "S T AE1 N D"),
    ("start", "S T AA1 R T"), ("stay", "S T EY1"), ("step", "S T EH1 P"),
    ("stop", "S T AA1 P"), ("student", "S T UW1 D AH0 N T"), ("study", "S T AH1 D IY0"),
    ("take", "T EY1 K"), ("talk", "T AO1 K"), ("teach", "T IY1 CH"),
    ("teacher", "T IY1 CH ER0"), ("tell", "T EH1 L"), ("than", "DH AE1 N"),
    ("that", "DH AE1 T"), ("that's", "DH AE1 T S"), ("the", "DH AH0"),
    ("their", "DH EH1 R"), ("them", "DH EH1 M"), ("then", "DH EH1 N"),
    ("there", "DH EH1 R"), ("these", "DH IY1 Z"), ("they", "DH EY1"),
    ("thing", "TH IH1 NG"), ("think", "TH IH1 NG K"), ("this", "DH IH1 S"),
    ("those", "DH OW1 Z"), ("through", "TH R UW1"), ("time", "T AY1 M"),
    ("today", "T AH0 D EY1"), ("tomorrow", "T AH0 M AA1 R OW0"),
    ("tonight", "T AH0 N AY1 T"), ("too", "T UW1"), ("try", "T R AY1"),
    ("turn", "T ER1 N"), ("two", "T UW1"), ("under", "AH1 N D ER0"),
    ("understand", "AH2 N D ER0 S T AE1 N D"), ("up", "AH1 P"),
    ("us", "AH1 S"), ("use", "Y UW1 Z"), ("very", "V EH1 R IY0"),
    ("visit", "V IH1 Z AH0 T"), ("wait", "W EY1 T"), ("walk", "W AO1 K"),
    ("want", "W AA1 N T"), ("was", "W AH1 Z"), ("watch", "W AA1 CH"),
    ("water", "W AO1 T ER0"), ("way", "W EY1"), ("we", "W IY1"),
    ("week", "W IY1 K"), ("well", "W EH1 L"), ("what", "W AH1 T"),
    ("when", "W EH1 N"), ("where", "W EH1 R"), ("which", "W IH1 CH"),
    ("who", "HH UW1"), ("why", "W AY1"), ("will", "W IH1 L"),
    ("win", "W IH1 N"), ("with", "W IH1 DH"), ("without", "W IH0 DH AW1 T"),
    ("woman", "W UH1 M AH0 N"), ("word", "W ER1 D"), ("work", "W ER1 K"),
    ("world", "W ER1 L D"), ("would", "W UH1 D"), ("write", "R AY1 T"),
    ("year", "Y IH1 R"), ("yes", "Y EH1 S"), ("you", "Y UW1"),
    ("your", "Y AO1 R"), ("worth", "W ER1 TH"), ("rather", "R AE1 DH ER0"),
    ("walked", "W AO1 K T"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dictionary_entries_parse_with_stress() {
        let it = word_to_phonemes("It");
        assert!(!it.approx);
        assert_eq!(it.phonemes[0], Phoneme { symbol: "IH", stress: 1 });
        assert_eq!(it.phonemes[1], Phoneme { symbol: "T", stress: 0 });
        let depends = word_to_phonemes("depends");
        assert!(!depends.approx);
        let symbols: Vec<&str> = depends.phonemes.iter().map(|p| p.symbol).collect();
        assert_eq!(symbols, vec!["D", "IH", "P", "EH", "N", "D", "Z"]);
    }

    #[test]
    fn unknown_words_fall_back_to_heuristic_and_are_flagged() {
        let expansion = word_to_phonemes("Jupiter");
        assert!(expansion.approx);
        assert!(!expansion.phonemes.is_empty());
        assert_eq!(expansion.word, "jupiter");
    }

    #[test]
    fn heuristic_handles_common_digraphs() {
        let word = word_to_phonemes("blabber");
        assert!(word.approx);
        let symbols: Vec<&str> = word.phonemes.iter().map(|p| p.symbol).collect();
        // b l ae b er  (doubled b de-duplicated)
        assert_eq!(symbols, vec!["B", "L", "AE", "B", "ER"]);
    }

    #[test]
    fn silent_final_e_is_dropped() {
        let word = word_to_phonemes("blaze");
        assert!(word.approx);
        let symbols: Vec<&str> = word.phonemes.iter().map(|p| p.symbol).collect();
        assert_eq!(symbols, vec!["B", "L", "EY", "Z"]);
    }

    #[test]
    fn non_alpha_input_yields_empty_expansion() {
        let empty = word_to_phonemes("!?,");
        assert!(empty.phonemes.is_empty());
        let stripped = word_to_phonemes("can't");
        // "cant" -> k ae n t via heuristic (not in dictionary)
        assert!(stripped.approx);
        assert_eq!(stripped.word, "cant");
    }

    #[test]
    fn expand_tokens_maps_each_token() {
        let tokens: Vec<String> = vec!["It".to_string(), "depends".to_string()];
        let expanded = expand_tokens(&tokens);
        assert_eq!(expanded.len(), 2);
        assert!(!expanded[0].approx);
        assert!(!expanded[1].approx);
    }
}
