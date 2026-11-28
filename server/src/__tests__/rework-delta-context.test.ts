import { describe, expect, it } from "vitest";
import {
  MAX_REWORK_DELTA_CHARS,
  MAX_REWORK_DELTA_DEFECTS,
  buildDeltaReworkContext,
  findSupersededQueuedWakeupIds,
  type ReworkDefectItem,
  type WakeupCandidate,
} from "../services/rework-delta-context.js";

function defect(code: string, overrides: Partial<ReworkDefectItem> = {}): ReworkDefectItem {
  return {
    code,
    summary: `${code} summary`,
    ...overrides,
  };
}

function wakeup(id: string, overrides: Partial<WakeupCandidate> = {}): WakeupCandidate {
  return {
    id,
    issueId: "issue-1",
    stepKey: "step-1",
    createdAtMs: 1_000,
    status: "queued",
    ...overrides,
  };
}

describe("buildDeltaReworkContext", () => {
  it("uses the full first-attempt mode with an empty prompt block", () => {
    const result = buildDeltaReworkContext({
      attemptNumber: 1,
      previousRunId: "run-previous",
      defects: [defect("QA_FAIL")],
      changedFiles: ["src/a.ts"],
    });

    expect(result).toEqual({
      mode: "full_first_attempt",
      promptBlock: "",
      includedDefectCount: 0,
      omittedDefectCount: 0,
      truncated: false,
    });
  });

  it("renders retry context with the previous run and changed files", () => {
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      previousRunId: "run-123",
      defects: [defect("QA_FAIL", { file: "src/a.ts" })],
      changedFiles: ["src/a.ts", "src/b.ts"],
    });

    expect(result.mode).toBe("delta");
    expect(result.promptBlock).toContain("## Delta rework context");
    expect(result.promptBlock).toContain("previousRunId: run-123");
    expect(result.promptBlock).toContain("changedFiles: src/a.ts, src/b.ts");
    expect(result.promptBlock).toContain("QA_FAIL");
    expect(result.includedDefectCount).toBe(1);
    expect(result.omittedDefectCount).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("prioritizes blocking and implicitly blocking defects before non-blocking defects", () => {
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      defects: [
        defect("NON_BLOCKING", { blocking: false }),
        defect("EXPLICIT_BLOCKING", { blocking: true }),
        defect("IMPLICIT_BLOCKING"),
      ],
    });

    expect(result.promptBlock.indexOf("EXPLICIT_BLOCKING")).toBeGreaterThan(-1);
    expect(result.promptBlock.indexOf("EXPLICIT_BLOCKING")).toBeLessThan(result.promptBlock.indexOf("NON_BLOCKING"));
    expect(result.promptBlock.indexOf("IMPLICIT_BLOCKING")).toBeLessThan(result.promptBlock.indexOf("NON_BLOCKING"));
    expect(result.promptBlock).toContain("[non-blocking] NON_BLOCKING");
  });

  it("deduplicates defects by code, summary, and file before counting", () => {
    const duplicate = defect("DUP", { file: "src/dup.ts" });
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      defects: [duplicate, { ...duplicate }, defect("OTHER")],
    });

    expect(result.includedDefectCount).toBe(2);
    expect(result.omittedDefectCount).toBe(0);
    expect(result.promptBlock.match(/\[blocking\] DUP/g)).toHaveLength(1);
  });

  it("keeps defects distinct when the nullable file part differs", () => {
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      defects: [
        defect("DUP", { file: null }),
        defect("DUP", { file: "src/a.ts" }),
      ],
    });

    expect(result.includedDefectCount).toBe(2);
  });

  it("caps the rendered defect list and counts omitted unique defects", () => {
    const defects = Array.from({ length: MAX_REWORK_DELTA_DEFECTS + 2 }, (_, index) =>
      defect(`DEFECT_${index + 1}`, { blocking: false }),
    );
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      defects,
    });

    expect(result.includedDefectCount).toBe(MAX_REWORK_DELTA_DEFECTS);
    expect(result.omittedDefectCount).toBe(2);
    expect(result.promptBlock).toContain("DEFECT_6");
    expect(result.promptBlock).not.toContain("DEFECT_7 —");
    expect(result.promptBlock).toContain("Omitted defects: 2");
  });

  it("keeps a late blocking defect inside the cap ahead of earlier non-blocking defects", () => {
    const defects = Array.from({ length: MAX_REWORK_DELTA_DEFECTS }, (_, index) =>
      defect(`NON_BLOCKING_${index + 1}`, { blocking: false }),
    );
    defects.push(defect("LATE_BLOCKING", { blocking: true }));

    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      defects,
    });

    expect(result.includedDefectCount).toBe(MAX_REWORK_DELTA_DEFECTS);
    expect(result.promptBlock).toContain("LATE_BLOCKING");
    expect(result.promptBlock.indexOf("LATE_BLOCKING")).toBeLessThan(result.promptBlock.indexOf("NON_BLOCKING_1"));
  });

  it("clamps the prompt block to maxChars and marks it truncated", () => {
    const result = buildDeltaReworkContext({
      attemptNumber: 2,
      previousRunId: "run-long",
      defects: [defect("LONG_DEFECT", { summary: "x".repeat(500) })],
      changedFiles: ["src/a.ts"],
      maxChars: 180,
    });

    expect(result.promptBlock.length).toBeLessThanOrEqual(180);
    expect(result.truncated).toBe(true);
    expect(result.includedDefectCount).toBe(1);
  });

  it("truncates without splitting a unicode surrogate pair", () => {
    const input = {
      attemptNumber: 2,
      defects: [defect("UNICODE", { summary: "before 😀 after" })],
    };
    const full = buildDeltaReworkContext(input);
    const emojiStart = full.promptBlock.indexOf("😀");
    const result = buildDeltaReworkContext({
      ...input,
      maxChars: emojiStart + 1,
    });
    const lastCode = result.promptBlock.charCodeAt(result.promptBlock.length - 1);

    expect(emojiStart).toBeGreaterThan(-1);
    expect(result.truncated).toBe(true);
    expect(result.promptBlock.includes("😀")).toBe(false);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
  });

  it("does not mark exact-length or shorter prompt blocks as truncated", () => {
    const first = buildDeltaReworkContext({
      attemptNumber: 2,
      defects: [defect("SIZE_CHECK")],
    });
    const exact = buildDeltaReworkContext({
      attemptNumber: 2,
      defects: [defect("SIZE_CHECK")],
      maxChars: first.promptBlock.length,
    });

    expect(first.promptBlock.length).toBeLessThanOrEqual(MAX_REWORK_DELTA_CHARS);
    expect(exact.promptBlock).toBe(first.promptBlock);
    expect(exact.truncated).toBe(false);
  });
});

describe("findSupersededQueuedWakeupIds", () => {
  it("returns older queued wakeups for the same issue and step", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-new", { createdAtMs: 3_000 }),
      wakeup("w-old", { createdAtMs: 1_000 }),
      wakeup("w-middle", { createdAtMs: 2_000 }),
    ]);

    expect(result).toEqual(["w-old", "w-middle"]);
  });

  it("does not group different issues or step keys together", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-a", { issueId: "issue-1", stepKey: "step-1", createdAtMs: 1_000 }),
      wakeup("w-b", { issueId: "issue-1", stepKey: "step-2", createdAtMs: 2_000 }),
      wakeup("w-c", { issueId: "issue-2", stepKey: "step-1", createdAtMs: 3_000 }),
    ]);

    expect(result).toEqual([]);
  });

  it("treats missing and null step keys as the same group", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-null", { stepKey: null, createdAtMs: 1_000 }),
      wakeup("w-missing", { stepKey: undefined, createdAtMs: 2_000 }),
    ]);

    expect(result).toEqual(["w-null"]);
  });

  it("keeps the lexicographically largest id when creation timestamps tie", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-b", { createdAtMs: 1_000 }),
      wakeup("w-z", { createdAtMs: 1_000 }),
      wakeup("w-a", { createdAtMs: 1_000 }),
    ]);

    expect(result).toEqual(["w-a", "w-b"]);
  });

  it("never returns running, completed, or cancelled wakeups", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-queued-old", { createdAtMs: 1_000 }),
      wakeup("w-queued-new", { createdAtMs: 2_000 }),
      wakeup("w-running", { createdAtMs: 3_000, status: "running" }),
      wakeup("w-completed", { createdAtMs: 4_000, status: "completed" }),
      wakeup("w-cancelled", { createdAtMs: 5_000, status: "cancelled" }),
    ]);

    expect(result).toEqual(["w-queued-old"]);
  });

  it("does not cancel a lone queued wakeup when only a running wakeup is newer", () => {
    const result = findSupersededQueuedWakeupIds([
      wakeup("w-queued", { createdAtMs: 1_000 }),
      wakeup("w-running", { createdAtMs: 2_000, status: "running" }),
    ]);

    expect(result).toEqual([]);
  });

  it("returns deterministic oldest-first ids independent of input order", () => {
    const forward = findSupersededQueuedWakeupIds([
      wakeup("w-1", { createdAtMs: 1_000 }),
      wakeup("w-2", { createdAtMs: 2_000 }),
      wakeup("w-3", { createdAtMs: 3_000 }),
      wakeup("w-4", { createdAtMs: 4_000 }),
    ]);
    const shuffled = findSupersededQueuedWakeupIds([
      wakeup("w-3", { createdAtMs: 3_000 }),
      wakeup("w-1", { createdAtMs: 1_000 }),
      wakeup("w-4", { createdAtMs: 4_000 }),
      wakeup("w-2", { createdAtMs: 2_000 }),
    ]);

    expect(forward).toEqual(["w-1", "w-2", "w-3"]);
    expect(shuffled).toEqual(forward);
  });
});
