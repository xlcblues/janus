import { describe, expect, it } from "vitest";
import { mergePartialTranscript } from "./asrMerge";

describe("mergePartialTranscript (M26 live ASR echo)", () => {
  it("appends only newly recognized words on a shared prefix", () => {
    expect(mergePartialTranscript("hello world", "hello world today")).toBe("hello world today");
    expect(mergePartialTranscript("i am going", "i am going to the store")).toBe(
      "i am going to the store",
    );
  });

  it("keeps punctuation attached to words when aligning", () => {
    expect(mergePartialTranscript("hi, how are you", "hi, how are you doing")).toBe(
      "hi, how are you doing",
    );
  });

  it("keeps the previous text when the new poll has no extra words", () => {
    expect(mergePartialTranscript("hello world", "hello world")).toBe("hello world");
  });

  it("replaces the echo when recognition changes with no overlap", () => {
    expect(mergePartialTranscript("i am going", "i'm going to the store")).toBe(
      "i'm going to the store",
    );
  });

  it("handles empty inputs gracefully", () => {
    expect(mergePartialTranscript("", "hello")).toBe("hello");
    expect(mergePartialTranscript("hello", "")).toBe("hello");
    expect(mergePartialTranscript("", "")).toBe("");
    expect(mergePartialTranscript("  ", " hello  ")).toBe("hello");
  });
});
