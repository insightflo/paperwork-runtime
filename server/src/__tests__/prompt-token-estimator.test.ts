import { describe, expect, it } from "vitest";
import { estimateMessageListTokens, estimatePromptTokens } from "../services/prompt-token-estimator.js";

describe("estimatePromptTokens", () => {
  it("returns zeros for an empty string", () => {
    expect(estimatePromptTokens("")).toEqual({
      estimatedTokens: 0,
      asciiChars: 0,
      cjkChars: 0,
      codeFenceBlocks: 0,
    });
  });

  it("estimates pure English ASCII text", () => {
    expect(estimatePromptTokens("hello world")).toEqual({
      estimatedTokens: 3,
      asciiChars: 11,
      cjkChars: 0,
      codeFenceBlocks: 0,
    });
  });

  it("counts Korean and CJK characters with the CJK weight", () => {
    expect(estimatePromptTokens("안녕하세요世界")).toEqual({
      estimatedTokens: 9,
      asciiChars: 0,
      cjkChars: 7,
      codeFenceBlocks: 0,
    });
  });

  it("adds overhead for fenced code blocks", () => {
    expect(estimatePromptTokens("```ts\nconst x = 1;\n```")).toEqual({
      estimatedTokens: 10,
      asciiChars: 22,
      cjkChars: 0,
      codeFenceBlocks: 1,
    });
  });

  it("estimates mixed ASCII, CJK, and other non-ASCII text", () => {
    expect(estimatePromptTokens("Hello 안녕! café 😀")).toEqual({
      estimatedTokens: 7,
      asciiChars: 12,
      cjkChars: 2,
      codeFenceBlocks: 0,
    });
  });
});

describe("estimateMessageListTokens", () => {
  it("returns zero for an empty message list", () => {
    expect(estimateMessageListTokens([])).toBe(0);
  });

  it("sums message estimates, per-message overhead, and priming overhead", () => {
    expect(estimateMessageListTokens([
      { role: "user", content: "hi" },
      { role: "assistant", content: "안녕" },
    ])).toBe(14);
  });
});
