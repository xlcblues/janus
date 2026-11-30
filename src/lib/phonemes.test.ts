import { describe, expect, it } from "vitest";
import {
  dedupeWeakHints,
  ipaGlyph,
  stressLabel,
  weakPhonemeFromStats,
  weakPhonemeHints,
} from "./phonemes";
import type { PhonemeFeedback, WeakPhoneme } from "./api";

describe("phoneme display helpers", () => {
  it("maps ARPABET symbols to IPA-style glyphs", () => {
    expect(ipaGlyph("TH")).toBe("θ");
    expect(ipaGlyph("DH")).toBe("ð");
    expect(ipaGlyph("EY")).toBe("eɪ");
    expect(ipaGlyph("NG")).toBe("ŋ");
    // Unknown symbols fall back to the raw ARPABET text.
    expect(ipaGlyph("??")).toBe("??");
  });

  it("labels CMUdict stress digits", () => {
    expect(stressLabel(0)).toBe("");
    expect(stressLabel(1)).toBe("重音");
    expect(stressLabel(2)).toBe("次重音");
  });

  it("extracts only weak phonemes with display hints", () => {
    const feedback: PhonemeFeedback[] = [
      { phoneme: "IH", word: "it", stress: 1, confidence: 0.95, weak: false, approx: false },
      { phoneme: "TH", word: "think", stress: 1, confidence: 0.6, weak: true, approx: false },
      { phoneme: "ER", word: "blur", stress: 0, confidence: 0.5, weak: true, approx: true },
    ];
    const hints = weakPhonemeHints(feedback);
    expect(hints).toHaveLength(2);
    expect(hints[0]).toMatchObject({
      glyph: "θ",
      arpabet: "TH",
      word: "think",
      stressLabel: "重音",
      confidencePercent: 60,
      approx: false,
    });
    expect(hints[1].approx).toBe(true);
  });

  it("formats aggregated stats entries", () => {
    const weak: WeakPhoneme = { phoneme: "IH", word: "it", attempts: 3, avg_confidence: 0.55 };
    const hint = weakPhonemeFromStats(weak);
    expect(hint.glyph).toBe("ɪ");
    expect(hint.confidencePercent).toBe(55);
    expect(hint.word).toBe("it");
  });

  it("de-duplicates hints sharing a phoneme and word, keeping the weakest", () => {
    const hints = [
      { glyph: "θ", arpabet: "TH", word: "think", stressLabel: "", confidencePercent: 60, approx: false },
      { glyph: "θ", arpabet: "TH", word: "think", stressLabel: "", confidencePercent: 45, approx: false },
    ];
    const result = dedupeWeakHints(hints);
    expect(result).toHaveLength(1);
    expect(result[0].confidencePercent).toBe(45);
  });
});
