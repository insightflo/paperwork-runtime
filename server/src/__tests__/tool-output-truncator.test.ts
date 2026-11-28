import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  truncateToolOutput,
} from "../services/tool-output-truncator.js";

const MARKER_PATTERN = /\n\.\.\. \[truncated (\d+) chars\] \.\.\.\n/;

describe("truncateToolOutput", () => {
  it("passes through under-budget output unchanged", () => {
    const output = "short tool output";
    expect(truncateToolOutput(output, { maxChars: 200 })).toEqual({
      text: output,
      truncated: false,
      originalChars: output.length,
      omittedChars: 0,
    });
  });

  it("passes through output at the exact boundary unchanged", () => {
    const output = "x".repeat(200);
    expect(truncateToolOutput(output, { maxChars: 200 })).toEqual({
      text: output,
      truncated: false,
      originalChars: 200,
      omittedChars: 0,
    });
  });

  it("preserves head and trailing summary output with an explicit middle marker", () => {
    const headLine = "beginning: tool invocation started\n";
    const tailLine = "\nerror: final summary line";
    const output = `${headLine}${"x".repeat(500)}${tailLine}`;
    const result = truncateToolOutput(output, { maxChars: 240 });

    expect(result.truncated).toBe(true);
    expect(result.originalChars).toBe(output.length);
    expect(result.text.startsWith(headLine)).toBe(true);
    expect(result.text.endsWith(tailLine)).toBe(true);
    expect(result.text).toContain(`\n... [truncated ${result.omittedChars} chars] ...\n`);
    expect(result.omittedChars).toBeGreaterThan(0);
  });

  it("keeps truncated text within the effective maxChars budget", () => {
    const output = `start\n${"middle\n".repeat(1200)}\nerror: tail summary`;
    for (const maxChars of [120, 121, 200, DEFAULT_MAX_TOOL_OUTPUT_CHARS]) {
      for (const headRatio of [undefined, 0.1, 0.35, 0.8]) {
        const result = truncateToolOutput(output, { maxChars, headRatio });
        expect(result.truncated).toBe(true);
        expect(result.text.length).toBeLessThanOrEqual(maxChars);
      }
    }
  });

  it("honors custom headRatio when splitting the content budget", () => {
    const output = `head\n${"x".repeat(1000)}\ntail`;
    const headHeavy = truncateToolOutput(output, { maxChars: 200, headRatio: 0.8 });
    const tailHeavy = truncateToolOutput(output, { maxChars: 200, headRatio: 0.1 });

    const headHeavyParts = splitAtMarker(headHeavy.text);
    const tailHeavyParts = splitAtMarker(tailHeavy.text);
    expect(headHeavyParts.head.length).toBeGreaterThan(tailHeavyParts.head.length);
    expect(tailHeavyParts.tail.length).toBeGreaterThan(headHeavyParts.tail.length);
  });

  it("clamps headRatio into the supported range", () => {
    const output = "x".repeat(1000);
    expect(truncateToolOutput(output, { maxChars: 200, headRatio: 0.01 }).text).toBe(
      truncateToolOutput(output, { maxChars: 200, headRatio: 0.1 }).text,
    );
    expect(truncateToolOutput(output, { maxChars: 200, headRatio: 0.99 }).text).toBe(
      truncateToolOutput(output, { maxChars: 200, headRatio: 0.8 }).text,
    );
  });

  it("clamps tiny maxChars values to the minimum effective budget", () => {
    const output = `start\n${"x".repeat(300)}\ntail`;
    const result = truncateToolOutput(output, { maxChars: 10 });

    expect(result.truncated).toBe(true);
    expect(result.text.length).toBeLessThanOrEqual(120);
    expect(result.text.length).toBeGreaterThan(10);
    expect(result.text.startsWith("start\n")).toBe(true);
    expect(result.text.endsWith("tail")).toBe(true);
  });

  it("reports the exact number of original characters omitted", () => {
    const output = "x".repeat(1000);
    const result = truncateToolOutput(output, { maxChars: 200 });
    const parts = splitAtMarker(result.text);

    expect(result.omittedChars).toBe(output.length - parts.head.length - parts.tail.length);
    expect(Number(parts.markerDigits)).toBe(result.omittedChars);
  });
});

function splitAtMarker(text: string) {
  const match = text.match(MARKER_PATTERN);
  expect(match).not.toBeNull();
  const marker = match![0];
  const markerIndex = text.indexOf(marker);
  return {
    head: text.slice(0, markerIndex),
    tail: text.slice(markerIndex + marker.length),
    markerDigits: match![1],
  };
}
