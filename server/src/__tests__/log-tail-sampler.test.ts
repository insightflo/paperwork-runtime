import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_LOG_LINES,
  DEFAULT_TAIL_LINES,
  sampleLogTailForPrompt,
} from "../services/log-tail-sampler.js";

describe("sampleLogTailForPrompt", () => {
  it("passes through logs under the line budget unchanged", () => {
    const rawLog = [
      "boot started",
      "worker heartbeat ok",
      "ERROR recovered before shutdown",
    ].join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 5, tailLines: 2 });

    expect(result.text).toBe(rawLog);
    expect(result.keptLines).toBe(3);
    expect(result.omittedLines).toBe(0);
    expect(result.signalLinesPreserved).toBe(1);
  });

  it("preserves prefix signal lines in original order before the tail", () => {
    const rawLog = [
      "boot started",
      "ERROR first failure happened",
      "noise alpha",
      "noise beta",
      "panic secondary failure",
      "noise gamma",
      "exception third failure",
      "noise delta",
      "tail one",
      "tail two",
      "tail three",
    ].join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 6, tailLines: 3 });

    expect(result.text).toBe([
      "ERROR first failure happened",
      "panic secondary failure",
      "exception third failure",
      "... [5 lines omitted] ...",
      "tail one",
      "tail two",
      "tail three",
    ].join("\n"));
    expect(result.keptLines).toBe(6);
    expect(result.omittedLines).toBe(5);
    expect(result.signalLinesPreserved).toBe(3);
  });

  it("splits CRLF logs without retaining carriage returns", () => {
    const rawLog = [
      "boot started",
      "noise alpha",
      "tail one",
      "tail two",
    ].join("\r\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 3, tailLines: 2 });

    expect(result.text).toBe([
      "... [2 lines omitted] ...",
      "tail one",
      "tail two",
    ].join("\n"));
    expect(result.text).not.toContain("\r");
  });

  it("normalizes CRLF line endings for logs under the line budget", () => {
    const result = sampleLogTailForPrompt("first\r\nsecond", { maxLines: 2, tailLines: 1 });

    expect(result.text).toBe("first\nsecond");
    expect(result.text).not.toContain("\r");
    expect(result.keptLines).toBe(2);
  });

  it("uses singular wording when exactly one line is omitted", () => {
    const rawLog = [
      "noise one",
      "tail one",
      "tail two",
    ].join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 2, tailLines: 2 });

    expect(result.text).toBe([
      "... [1 line omitted] ...",
      "tail one",
      "tail two",
    ].join("\n"));
    expect(result.omittedLines).toBe(1);
  });

  it("always preserves the requested tail lines", () => {
    const rawLog = Array.from({ length: 12 }, (_, index) => `line-${index + 1}`).join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 5, tailLines: 4 });

    expect(result.text).toBe([
      "... [8 lines omitted] ...",
      "line-9",
      "line-10",
      "line-11",
      "line-12",
    ].join("\n"));
    expect(result.keptLines).toBe(4);
    expect(result.omittedLines).toBe(8);
    expect(result.signalLinesPreserved).toBe(0);
  });

  it("enforces maxLines as the budget for retained log lines", () => {
    const rawLog = Array.from({ length: 20 }, (_, index) => (
      index < 10 ? `ERROR row ${index + 1}` : `noise row ${index + 1}`
    )).join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 5, tailLines: 3 });

    expect(result.keptLines).toBe(5);
    expect(result.omittedLines).toBe(15);
    expect(result.signalLinesPreserved).toBe(2);
    expect(result.text).toBe([
      "ERROR row 1",
      "ERROR row 2",
      "... [15 lines omitted] ...",
      "noise row 18",
      "noise row 19",
      "noise row 20",
    ].join("\n"));
  });

  it("clamps tailLines to maxLines", () => {
    const rawLog = Array.from({ length: 8 }, (_, index) => `line-${index + 1}`).join("\n");

    const result = sampleLogTailForPrompt(rawLog, { maxLines: 3, tailLines: 10 });

    expect(result.keptLines).toBe(3);
    expect(result.text).toBe([
      "... [5 lines omitted] ...",
      "line-6",
      "line-7",
      "line-8",
    ].join("\n"));
  });

  it("handles empty input as an unchanged empty log", () => {
    const result = sampleLogTailForPrompt("");

    expect(result.text).toBe("");
    expect(result.keptLines).toBe(1);
    expect(result.omittedLines).toBe(0);
    expect(result.signalLinesPreserved).toBe(0);
  });

  it("uses the exported defaults when options are omitted", () => {
    expect(DEFAULT_MAX_LOG_LINES).toBe(80);
    expect(DEFAULT_TAIL_LINES).toBe(30);

    const rawLog = Array.from({ length: 81 }, (_, index) => `line-${index + 1}`).join("\n");
    const result = sampleLogTailForPrompt(rawLog);

    expect(result.keptLines).toBe(30);
    expect(result.omittedLines).toBe(51);
    expect(result.text.endsWith("line-81")).toBe(true);
  });
});
