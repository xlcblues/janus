/**
 * M27 phoneme display helpers.
 *
 * The backend scores pronunciation at the phoneme level using ARPABET
 * symbols (with CMUdict-style stress digits). This module maps ARPABET to
 * readable IPA-style glyphs and formats phoneme feedback for the speaking UI.
 */

import type { PhonemeFeedback, WeakPhoneme } from "./api";

/** ARPABET -> IPA-style display glyph (kept ASCII-friendly for the UI). */
const ARPABET_TO_IPA: Record<string, string> = {
  AA: "ɑ",
  AE: "æ",
  AH: "ʌ",
  AO: "ɔ",
  AW: "aʊ",
  AY: "aɪ",
  B: "b",
  CH: "tʃ",
  D: "d",
  DH: "ð",
  EH: "ɛ",
  ER: "ɜ",
  EY: "eɪ",
  F: "f",
  G: "ɡ",
  HH: "h",
  IH: "ɪ",
  IY: "i",
  JH: "dʒ",
  K: "k",
  L: "l",
  M: "m",
  N: "n",
  NG: "ŋ",
  OW: "oʊ",
  OY: "ɔɪ",
  P: "p",
  R: "r",
  S: "s",
  SH: "ʃ",
  T: "t",
  TH: "θ",
  UH: "ʊ",
  UW: "u",
  V: "v",
  W: "w",
  Y: "j",
  Z: "z",
  ZH: "ʒ",
};

/** Convert an ARPABET symbol to its IPA-style display glyph. */
export function ipaGlyph(arpabet: string): string {
  return ARPABET_TO_IPA[arpabet.toUpperCase()] ?? arpabet;
}

/** Human-readable stress label for CMUdict stress digits. */
export function stressLabel(stress: number): string {
  if (stress === 1) return "重音";
  if (stress === 2) return "次重音";
  return "";
}

/**
 * One weak-phoneme practice hint, e.g. `θ` in "think"（重音 62%）.
 */
export interface WeakPhonemeHint {
  glyph: string;
  arpabet: string;
  word: string;
  stressLabel: string;
  confidencePercent: number;
  approx: boolean;
}

/** Build display hints from per-phoneme feedback, keeping only weak ones. */
export function weakPhonemeHints(feedback: PhonemeFeedback[]): WeakPhonemeHint[] {
  return feedback
    .filter((entry) => entry.weak)
    .map((entry) => ({
      glyph: ipaGlyph(entry.phoneme),
      arpabet: entry.phoneme,
      word: entry.word,
      stressLabel: stressLabel(entry.stress),
      confidencePercent: Math.round(entry.confidence * 100),
      approx: entry.approx,
    }));
}

/** Format an aggregated weak phoneme from stats into a display hint. */
export function weakPhonemeFromStats(weak: WeakPhoneme): WeakPhonemeHint {
  return {
    glyph: ipaGlyph(weak.phoneme),
    arpabet: weak.phoneme,
    word: weak.word,
    stressLabel: "",
    confidencePercent: Math.round(weak.avg_confidence * 100),
    approx: false,
  };
}

/** De-duplicate hints that share the same phoneme + word (keep the weakest). */
export function dedupeWeakHints(hints: WeakPhonemeHint[]): WeakPhonemeHint[] {
  const seen = new Map<string, WeakPhonemeHint>();
  for (const hint of hints) {
    const key = `${hint.arpabet}:${hint.word}`;
    const existing = seen.get(key);
    if (!existing || hint.confidencePercent < existing.confidencePercent) {
      seen.set(key, hint);
    }
  }
  return [...seen.values()];
}
