import { describe, expect, it } from "vitest";
import { sampleJsonlStream } from "../services/jsonl-stream-sampler.js";

function infoLine(index: number): string {
  return `{"level":"info","message":"line ${index}"}`;
}

function numberedInfoLines(count: number): string[] {
  return Array.from({ length: count }, (_value, index) => infoLine(index));
}

describe("sampleJsonlStream", () => {
  it("handles empty input", () => {
    expect(sampleJsonlStream("")).toEqual({
      text: "",
      totalLines: 0,
      keptLines: 0,
      omittedLines: 0,
      errorLinesPrioritized: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("returns short JSONL input untouched", () => {
    const input = [
      '{"level":"info","message":"one"}',
      '{"level":"error","message":"two"}',
    ].join("\n");

    expect(sampleJsonlStream(input)).toEqual({
      text: input,
      totalLines: 2,
      keptLines: 2,
      omittedLines: 0,
      errorLinesPrioritized: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("keeps head, tail, and prioritized middle error lines with omitted markers", () => {
    const lines = numberedInfoLines(12);
    lines[3] = '{"level":"ERROR","message":"middle failure"}';
    lines[5] = '{"severity":"warn","message":"middle warning"}';
    lines[7] = '{"error":{"code":500},"message":"middle object error"}';
    const input = lines.join("\n");

    const result = sampleJsonlStream(input, { maxLines: 8, headLines: 2, tailLines: 2 });

    expect(result.text).toBe([
      lines[0],
      lines[1],
      '{"_omitted":1}',
      lines[3],
      '{"_omitted":1}',
      lines[5],
      '{"_omitted":1}',
      lines[7],
      '{"_omitted":2}',
      lines[10],
      lines[11],
    ].join("\n"));
    expect(result.totalLines).toBe(12);
    expect(result.keptLines).toBe(7);
    expect(result.omittedLines).toBe(5);
    expect(result.errorLinesPrioritized).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(Math.max(0, input.length - result.text.length));
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("does not scan middle lines when prioritizeErrorLines is false", () => {
    const lines = numberedInfoLines(12);
    lines[4] = '{"level":"error","message":"middle failure"}';

    const result = sampleJsonlStream(lines.join("\n"), {
      maxLines: 6,
      headLines: 2,
      tailLines: 2,
      prioritizeErrorLines: false,
    });

    expect(result.text).toBe([
      lines[0],
      lines[1],
      '{"_omitted":8}',
      lines[10],
      lines[11],
    ].join("\n"));
    expect(result.keptLines).toBe(4);
    expect(result.omittedLines).toBe(8);
    expect(result.errorLinesPrioritized).toBe(0);
    expect(result.truncated).toBe(true);
  });

  it("handles malformed non-JSON lines gracefully with the raw error fallback", () => {
    const lines = numberedInfoLines(12);
    lines[4] = "not json error: database exploded";
    lines[6] = "{broken json";

    const result = sampleJsonlStream(lines.join("\n"), {
      maxLines: 5,
      headLines: 1,
      tailLines: 1,
    });

    expect(result.text).toBe([
      lines[0],
      '{"_omitted":3}',
      lines[4],
      '{"_omitted":6}',
      lines[11],
    ].join("\n"));
    expect(result.keptLines).toBe(3);
    expect(result.omittedLines).toBe(9);
    expect(result.errorLinesPrioritized).toBe(1);
  });

  it("normalizes CRLF line endings and ignores blank lines", () => {
    const rawJsonl = '{"level":"info","message":"one"}\r\n\r\n{"level":"error","message":"two"}\r\n';

    const result = sampleJsonlStream(rawJsonl);

    expect(result.text).toBe([
      '{"level":"info","message":"one"}',
      '{"level":"error","message":"two"}',
    ].join("\n"));
    expect(result.text).not.toContain("\r");
    expect(result.totalLines).toBe(2);
    expect(result.keptLines).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.charsSaved).toBe(rawJsonl.length - result.text.length);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("sanitizes negative, fractional, and non-finite numeric options", () => {
    const twelveLines = numberedInfoLines(12).join("\n");

    const negativeHeadResult = sampleJsonlStream(twelveLines, {
      maxLines: 4,
      headLines: -3,
      tailLines: 1.9,
      prioritizeErrorLines: false,
    });
    expect(negativeHeadResult.text).toBe(infoLine(11));
    expect(negativeHeadResult.keptLines).toBe(1);
    expect(negativeHeadResult.omittedLines).toBe(11);

    const infiniteHeadResult = sampleJsonlStream(numberedInfoLines(20).join("\n"), {
      maxLines: 12,
      headLines: Number.POSITIVE_INFINITY,
      tailLines: 2,
      prioritizeErrorLines: false,
    });
    expect(infiniteHeadResult.keptLines).toBe(12);
    expect(infiniteHeadResult.text).toContain('{"_omitted":8}');
    expect(infiniteHeadResult.text.startsWith(infoLine(0))).toBe(true);
    expect(infiniteHeadResult.text.endsWith(infoLine(19))).toBe(true);

    const nanMaxResult = sampleJsonlStream(numberedInfoLines(45).join("\n"), {
      maxLines: Number.NaN,
      prioritizeErrorLines: false,
    });
    expect(nanMaxResult.keptLines).toBe(20);
    expect(nanMaxResult.totalLines).toBe(45);
    expect(nanMaxResult.truncated).toBe(true);
  });
});
