import { describe, expect, it } from "vitest";
import type { heartbeatRuns } from "@paperclipai/db";
import {
  buildFailedIssueRunAutoBlockedComment,
  buildMissionChildRunOutputComment,
  MISSION_CHILD_RUN_OUTPUT_COMMENT_MAX_CHARS,
} from "../services/heartbeat-run-presentation.js";
import { summarizeHeartbeatRunResultJson } from "../services/heartbeat-run-summary.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;

function makeRun(overrides: Partial<HeartbeatRunRow>): HeartbeatRunRow {
  return {
    id: "run-test",
    status: "failed",
    contextSnapshot: { paperclipUserFacingLanguage: "en" },
    error: null,
    errorCode: null,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    retryOfRunId: null,
    processLossRetryCount: 0,
    ...overrides,
  } as HeartbeatRunRow;
}

function fencedText(comment: string) {
  const match = comment.match(/```text\n([\s\S]*?)\n```/);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

const classification = {
  category: "adapter" as const,
  reasonCode: "TEST_FAILURE",
  summary: "test failure",
  fallbackCandidates: [],
};

describe("summarizeHeartbeatRunResultJson hot-path compaction", () => {
  it("passes normal text fields through unchanged", () => {
    const input = {
      summary: "short summary",
      result: "ok",
      message: "done",
      error: "Error: small failure\n    at node:internal/modules/cjs/loader:1:1",
    };

    expect(summarizeHeartbeatRunResultJson(input)).toEqual(input);
  });

  it("compacts oversized noisy error stacks before summary truncation", () => {
    const nodeFrame = "    at node:internal/modules/cjs/loader:1:1";
    const appFrame = "    at runWorker (/src/server.ts:10:5)";
    const rawError = [
      "Error: adapter failed while streaming tool output",
      ...Array.from({ length: 120 }, () => nodeFrame),
      ...Array.from({ length: 40 }, () => appFrame),
    ].join("\n");

    const summary = summarizeHeartbeatRunResultJson({ error: rawError });
    const compacted = summary?.error as string;

    expect(rawError.length).toBeGreaterThan(2_000);
    expect(compacted).toContain("Error: adapter failed while streaming tool output");
    expect(compacted).not.toContain("node:internal");
    expect(compacted).toContain("stack frames omitted");
    expect(compacted.length).toBeLessThanOrEqual(500);
    expect(compacted.length).toBeLessThan(rawError.length * 0.1);
  });
});

describe("buildMissionChildRunOutputComment hot-path compaction", () => {
  it("keeps normal captured output unchanged", () => {
    const stdout = "line one\nline two receipt rcpt-small";
    const comment = buildMissionChildRunOutputComment(makeRun({
      id: "run-small",
      status: "succeeded",
      stdoutExcerpt: stdout,
    }));

    expect(fencedText(comment)).toBe(stdout);
    expect(comment).toContain("`run-small`");
  });

  it("bounds oversized unique captured output with head and tail context", () => {
    const stdout = Array.from({ length: 500 }, (_, index) => `line-${index}-${"x".repeat(32)}`).join("\n");
    expect(stdout.length).toBeGreaterThan(MISSION_CHILD_RUN_OUTPUT_COMMENT_MAX_CHARS);

    const comment = buildMissionChildRunOutputComment(makeRun({
      id: "run-large",
      status: "succeeded",
      stdoutExcerpt: stdout,
    }));
    const captured = fencedText(comment);

    expect(captured.length).toBeLessThanOrEqual(MISSION_CHILD_RUN_OUTPUT_COMMENT_MAX_CHARS);
    expect(captured).toContain("... [truncated ");
    expect(captured).toContain("line-0-");
    expect(captured).toContain("line-499-");
    expect(captured.length).toBeLessThan(stdout.length);
  });

  it("collapses highly repetitive oversized captured output before truncation", () => {
    const repeatedLine = "tool output heartbeat tick";
    const stdout = [
      "run start receipt-first",
      ...Array.from({ length: 1400 }, () => repeatedLine),
      "final receipt rcpt-final",
    ].join("\n");
    expect(stdout.length).toBeGreaterThan(MISSION_CHILD_RUN_OUTPUT_COMMENT_MAX_CHARS * 2);

    const comment = buildMissionChildRunOutputComment(makeRun({
      id: "run-repetitive",
      status: "succeeded",
      stdoutExcerpt: stdout,
    }));
    const captured = fencedText(comment);

    expect(captured).toContain("run start receipt-first");
    expect(captured).toContain("final receipt rcpt-final");
    expect(captured.split(repeatedLine).length - 1).toBe(1);
    expect(captured.length).toBeLessThan(stdout.length * 0.05);
  });
});

describe("buildFailedIssueRunAutoBlockedComment hot-path compaction", () => {
  it("keeps normal failure excerpts unchanged", () => {
    const error = "Error: small failure\n    at node:internal/modules/cjs/loader:1:1";
    const comment = buildFailedIssueRunAutoBlockedComment({
      run: makeRun({ error }),
      classification,
    });

    expect(fencedText(comment)).toBe(error);
  });

  it("compacts oversized noisy failure excerpts", () => {
    const nodeFrame = "    at node:internal/modules/cjs/loader:1:1";
    const appFrame = "    at runWorker (/src/server.ts:10:5)";
    const rawError = [
      "Error: retry failed after noisy tool output",
      ...Array.from({ length: 120 }, () => nodeFrame),
      ...Array.from({ length: 40 }, () => appFrame),
    ].join("\n");

    const comment = buildFailedIssueRunAutoBlockedComment({
      run: makeRun({ error: rawError }),
      classification,
    });
    const captured = fencedText(comment);

    expect(rawError.length).toBeGreaterThan(1200);
    expect(captured).toContain("Error: retry failed after noisy tool output");
    expect(captured).not.toContain("node:internal");
    expect(captured).toContain("stack frames omitted");
    expect(captured.length).toBeLessThanOrEqual(1200);
    expect(captured.length).toBeLessThan(rawError.length * 0.2);
  });
});
