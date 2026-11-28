import { describe, expect, it } from "vitest";
import { truncateToolOutput } from "../services/tool-output-truncator.js";

describe("truncateToolOutput", () => {
  it("passes through output shorter than maxChars", () => {
    const raw = "short output";

    expect(truncateToolOutput(raw, { maxChars: raw.length + 1 })).toEqual({
      text: raw,
      truncated: false,
      originalChars: raw.length,
      keptChars: raw.length,
      omittedChars: 0,
    });
  });

  it("passes through output exactly equal to maxChars", () => {
    const raw = "exactly sized output";

    expect(truncateToolOutput(raw, { maxChars: raw.length })).toEqual({
      text: raw,
      truncated: false,
      originalChars: raw.length,
      keptChars: raw.length,
      omittedChars: 0,
    });
  });

  it("returns empty text for zero maxChars", () => {
    expect(truncateToolOutput("non-empty output", { maxChars: 0 })).toEqual({
      text: "",
      truncated: true,
      originalChars: 16,
      keptChars: 0,
      omittedChars: 16,
    });
  });

  it("splits head and tail with the default ratio", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    expect(truncateToolOutput(raw, { maxChars: 40 })).toEqual({
      text: `${"H".repeat(8)}\n...[omitted 86 chars]...\n${"T".repeat(6)}`,
      truncated: true,
      originalChars: 100,
      keptChars: 14,
      omittedChars: 86,
    });
  });

  it("uses only the tail when headRatio is zero", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    expect(truncateToolOutput(raw, { maxChars: 40, headRatio: 0 })).toEqual({
      text: `\n...[omitted 86 chars]...\n${"T".repeat(14)}`,
      truncated: true,
      originalChars: 100,
      keptChars: 14,
      omittedChars: 86,
    });
  });

  it("uses only the head when headRatio is one", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    expect(truncateToolOutput(raw, { maxChars: 40, headRatio: 1 })).toEqual({
      text: `${"H".repeat(14)}\n...[omitted 86 chars]...\n`,
      truncated: true,
      originalChars: 100,
      keptChars: 14,
      omittedChars: 86,
    });
  });

  it("falls back to a raw prefix when maxChars is smaller than the marker", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    expect(truncateToolOutput(raw, { maxChars: 20 })).toEqual({
      text: "H".repeat(20),
      truncated: true,
      originalChars: 100,
      keptChars: 20,
      omittedChars: 80,
    });
  });

  it("uses a custom marker template with the accurate omitted count", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    expect(
      truncateToolOutput(raw, {
        maxChars: 20,
        markerTemplate: "[cut {omitted}]",
      }),
    ).toEqual({
      text: `${"H".repeat(7)}[cut 88]${"T".repeat(5)}`,
      truncated: true,
      originalChars: 100,
      keptChars: 12,
      omittedChars: 88,
    });
  });

  it("keeps omittedChars accurate when its digit count affects the marker length", () => {
    const raw = `${"H".repeat(50)}${"T".repeat(50)}`;

    const result = truncateToolOutput(raw, { maxChars: 35 });

    expect(result.text).toBe(`${"H".repeat(5)}\n...[omitted 91 chars]...\n${"T".repeat(4)}`);
    expect(result.text).toHaveLength(35);
    expect(result.keptChars).toBe(9);
    expect(result.omittedChars).toBe(91);
    expect(result.originalChars - result.keptChars).toBe(result.omittedChars);
  });
});
