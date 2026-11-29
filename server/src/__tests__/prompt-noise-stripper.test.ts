import { describe, expect, it } from "vitest";
import { stripPromptNoise } from "../services/prompt-noise-stripper.js";

describe("stripPromptNoise", () => {
  it("passes clean text through unchanged", () => {
    const raw = "Plain prompt text\nwith a second line.";

    expect(stripPromptNoise(raw)).toEqual({
      cleaned: raw,
      ansiCodesRemoved: 0,
      htmlCommentsRemoved: 0,
      zeroWidthCharsRemoved: 0,
      savedChars: 0,
    });
  });

  it("removes ANSI color codes and counts each sequence", () => {
    const raw = "\u001B[31merror\u001B[0m plain";

    const result = stripPromptNoise(raw);

    expect(result.cleaned).toBe("error plain");
    expect(result.ansiCodesRemoved).toBe(2);
    expect(result.htmlCommentsRemoved).toBe(0);
    expect(result.zeroWidthCharsRemoved).toBe(0);
    expect(result.savedChars).toBe(9);
  });

  it("removes multiline HTML comments", () => {
    const raw = "before<!-- line one\nline two -->after";

    const result = stripPromptNoise(raw);

    expect(result.cleaned).toBe("beforeafter");
    expect(result.ansiCodesRemoved).toBe(0);
    expect(result.htmlCommentsRemoved).toBe(1);
    expect(result.zeroWidthCharsRemoved).toBe(0);
    expect(result.savedChars).toBe(26);
  });

  it("removes zero-width characters and BOM", () => {
    const raw = "a\u200Bb\u200Cc\u200Dd\uFEFFe";

    const result = stripPromptNoise(raw);

    expect(result.cleaned).toBe("ab\u200Cc\u200Dde");
    expect(result.ansiCodesRemoved).toBe(0);
    expect(result.htmlCommentsRemoved).toBe(0);
    expect(result.zeroWidthCharsRemoved).toBe(2);
    expect(result.savedChars).toBe(2);

    expect(stripPromptNoise(raw, { stripJoiners: true }).cleaned).toBe("abcde");
  });

  it("allows each stripping pass to be disabled independently", () => {
    const raw = "\u001B[31mred\u001B[0m<!-- hidden -->a\u200Bb";

    const ansiDisabled = stripPromptNoise(raw, { stripAnsi: false });
    expect(ansiDisabled.cleaned).toBe("\u001B[31mred\u001B[0mab");
    expect(ansiDisabled.ansiCodesRemoved).toBe(0);
    expect(ansiDisabled.htmlCommentsRemoved).toBe(1);
    expect(ansiDisabled.zeroWidthCharsRemoved).toBe(1);

    const commentsDisabled = stripPromptNoise(raw, { stripHtmlComments: false });
    expect(commentsDisabled.cleaned).toBe("red<!-- hidden -->ab");
    expect(commentsDisabled.ansiCodesRemoved).toBe(2);
    expect(commentsDisabled.htmlCommentsRemoved).toBe(0);
    expect(commentsDisabled.zeroWidthCharsRemoved).toBe(1);

    const zeroWidthDisabled = stripPromptNoise(raw, { stripZeroWidth: false });
    expect(zeroWidthDisabled.cleaned).toBe("reda\u200Bb");
    expect(zeroWidthDisabled.ansiCodesRemoved).toBe(2);
    expect(zeroWidthDisabled.htmlCommentsRemoved).toBe(1);
    expect(zeroWidthDisabled.zeroWidthCharsRemoved).toBe(0);
  });

  it("reports accurate counters and savedChars when all noise kinds are present", () => {
    const raw = "\u001B[31mA\u001B[0m<!-- x\ny -->\u200B\u200C\uFEFFZ";

    const result = stripPromptNoise(raw);

    expect(result).toEqual({
      cleaned: "A\u200CZ",
      ansiCodesRemoved: 2,
      htmlCommentsRemoved: 1,
      zeroWidthCharsRemoved: 2,
      savedChars: 23,
    });
  });
});
