import type { Db } from "@paperwork/db";
import { describe, expect, it } from "vitest";
import {
  classifyWorkflowExecutionHint,
  hasWorkflowExecutionHint,
  isExemptCloseoutSettlementWake,
  shouldHoldCloseoutIssueForOtherOwner,
} from "../services/workflow/control-flow/qa-workflow-hint.js";

// S1-11 unit contracts: the adapter_fallback closeout exemption, the retryOfRunId chain rule,
// and the settlement wake exception. The fake Db serves the chain query by inspecting the
// drizzle condition's bound primitives (run id + company id), so forged ancestry fails closed.
const companyId = "company-1";
const agentId = "agent-1";
const issueId = "issue-1";
const workflowRunId = "workflow-run-1";

type RunRow = {
  id: string;
  agentId: string;
  issueId: string | null;
  companyId?: string;
  retryOfRunId?: string | null;
  contextSnapshot: Record<string, unknown>;
};

function collectChunkPrimitives(chunk: unknown, out: string[] = []): string[] {
  if (typeof chunk === "string") out.push(chunk);
  else if (Array.isArray(chunk)) for (const item of chunk) collectChunkPrimitives(item, out);
  else if (chunk && typeof chunk === "object") {
    const record = chunk as { queryChunks?: unknown; value?: unknown };
    if ("queryChunks" in record) collectChunkPrimitives(record.queryChunks, out);
    else if ("value" in record) collectChunkPrimitives(record.value, out);
  }
  return out;
}

function chainDb(runs: RunRow[]): Db {
  return {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => ({
          limit: async () => {
            const bound = collectChunkPrimitives(condition);
            const row = runs.find(candidate => bound.includes(candidate.id)
              && (!candidate.companyId || bound.includes(candidate.companyId)));
            return row ? [row] : [];
          },
        }),
      }),
    }),
  } as unknown as Db;
}

// S1-11 rework 1: fake release transaction that serves the locked issue-owner read
// (select → from → where → for → limit). Empty means the row could not be locked/read.
// S1-12: the widened helper additionally reads the finalization flag (select → from → where,
// thenable, resolved as no settings row → flag off) and the other owner's liveness
// (select {id} → from → where → limit; the in-flight SQL clause is modeled by which owner
// rows the fake returns — no rows means the owner is not LIVE / its row is missing).
function issueOwnerDb(
  issue: { executionRunId: string | null; checkoutRunId: string | null } | null,
  ownerRuns: Array<{ id: string }> = [],
): Db {
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: (condition: unknown) => {
          if ("experimental" in fields) {
            return Promise.resolve([] as unknown[]);
          }
          const bound = collectChunkPrimitives(condition);
          if ("id" in fields) {
            return { limit: async () => ownerRuns.filter((row) => bound.includes(row.id)) };
          }
          return {
            for: () => ({ limit: async () => (issue ? [issue] : []) }),
          };
        },
      }),
    }),
  } as unknown as Db;
}

function closeoutRun(id: string, overrides: Partial<RunRow> = {}): RunRow {
  return {
    id,
    agentId,
    issueId,
    companyId,
    contextSnapshot: {
      source: "mission_supervision_closeout",
      wakeReason: "mission_terminal_run_closeout",
      workflowRunId,
    },
    ...overrides,
  };
}

function intermediateRun(id: string, wakeReason: string, retryOfRunId: string | null,
  contextExtras: Record<string, unknown> = {}): RunRow {
  return {
    id,
    agentId,
    issueId,
    companyId,
    retryOfRunId,
    contextSnapshot: {
      source: "mission_supervision_closeout",
      wakeReason,
      workflowRunId,
      ...contextExtras,
    },
  };
}

// S1-11 rework 2: the real provider 403 ladder writes its anchor only into the promoted run's
// context (retryOfRunId); those runs' heartbeat_runs.retry_of_run_id column is empty. Hop and
// anchor ids are UUID-shaped because an invalid context anchor must fail closed before the query.
const provider403HopId = "1a0b2c3d-4e5f-4678-89ab-cdef01234567";
const provider403AnchorId = "99a0b1c2-d3e4-45f6-8a7b-c8d9e0f1a2b3";

const fallbackWake = {
  reason: "adapter_fallback",
  requestKind: "adapter_fallback",
  workflowRunId: null,
  workflowStepRunId: null,
  workflowExecutionGeneration: null,
};

async function classifyCloseoutChild(runs: RunRow[], input: {
  wake?: Record<string, unknown>;
  retryOfRunId?: string;
  contextSource?: unknown;
  contextRunId?: unknown;
  issueId?: string | null;
} = {}): Promise<boolean> {
  return classifyWorkflowExecutionHint(chainDb(runs), {
    companyId, agentId, issueId: input.issueId ?? issueId, retryOfRunId: input.retryOfRunId ?? "child-run",
  }, {
    workflowStepRunId: null,
    workflowExecutionGeneration: null,
    contextStepRunId: null,
    contextRunId: input.contextRunId ?? workflowRunId,
    contextGeneration: null,
    contextSource: input.contextSource ?? "mission_supervision_closeout",
    wake: input.wake ?? fallbackWake,
    wakeRef: null,
  });
}

describe("succeeded closeout release holds an issue another run owns", () => {
  const releaseRun = {
    id: "closeout-run",
    status: "succeeded",
    contextSnapshot: {
      source: "mission_supervision_closeout",
      wakeReason: "mission_terminal_run_closeout",
      workflowRunId,
    },
  };
  const releaseIssue = { id: issueId, companyId };

  it("holds when another run owns both owner columns", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }),
      releaseRun, releaseIssue,
    )).resolves.toBe(true);
  });

  it("holds when another run owns only one owner column", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: null }),
      releaseRun, releaseIssue,
    )).resolves.toBe(true);
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: null, checkoutRunId: "other-run" }),
      releaseRun, releaseIssue,
    )).resolves.toBe(true);
  });

  it("does not hold when the closeout run itself owns the issue", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: releaseRun.id, checkoutRunId: releaseRun.id }),
      releaseRun, releaseIssue,
    )).resolves.toBe(false);
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: releaseRun.id }),
      releaseRun, releaseIssue,
    )).resolves.toBe(false);
  });

  it("does not hold when the issue has no owner", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: null, checkoutRunId: null }),
      releaseRun, releaseIssue,
    )).resolves.toBe(false);
  });

  it("does not hold for a failed closeout run (existing non-succeeded guard owns that case)", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }),
      { ...releaseRun, status: "failed" }, releaseIssue,
    )).resolves.toBe(false);
  });

  it("does not hold for a succeeded non-closeout run when the other owner row is missing or not live", async () => {
    // S1-12: without the closeout source the hold needs a LIVE other owner. The fake serves no
    // heartbeat_runs rows, so the other owner is missing/not live and the release proceeds as
    // today (a leftover lock must not stop the auto-completion of the issue).
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }),
      { ...releaseRun, contextSnapshot: { source: "issue_wakeup", workflowRunId } },
      releaseIssue,
    )).resolves.toBe(false);
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }),
      { ...releaseRun, contextSnapshot: null },
      releaseIssue,
    )).resolves.toBe(false);
  });

  it("holds for a succeeded non-closeout run when the in-flight rule returns the other owner", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }, [{ id: "other-run" }]),
      { ...releaseRun, contextSnapshot: { source: "issue_wakeup", workflowRunId } },
      releaseIssue,
    )).resolves.toBe(true);
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb({ executionRunId: "other-run", checkoutRunId: "other-run" }, [{ id: "unrelated-run" }]),
      { ...releaseRun, contextSnapshot: null },
      releaseIssue,
    )).resolves.toBe(false);
  });

  it("holds fail-closed in the recovery lane when the row cannot be locked", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb(null), releaseRun, releaseIssue, { skipLocked: true },
    )).resolves.toBe(true);
  });

  it("does not hold when the row is gone in the normal lane", async () => {
    await expect(shouldHoldCloseoutIssueForOtherOwner(
      issueOwnerDb(null), releaseRun, releaseIssue,
    )).resolves.toBe(false);
  });
});

describe("adapter_fallback closeout claim classification", () => {
  it("exempts a verified adapter_fallback wake whose workflowRunId is NULL", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run")])).resolves.toBe(false);
  });

  it("keeps an adapter_fallback wake with any workflowRunId classified as workflow execution", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run")], {
      wake: { ...fallbackWake, workflowRunId },
    })).resolves.toBe(true);
  });

  it("keeps an adapter_fallback wake fail-closed when requestKind differs from the reason", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run")], {
      wake: { ...fallbackWake, requestKind: "issue_assigned" },
    })).resolves.toBe(true);
  });

  it("keeps an adapter_fallback wake fail-closed without the closeout context source", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run")], {
      contextSource: "issue_wakeup",
    })).resolves.toBe(true);
  });

  it("keeps an adapter_fallback wake fail-closed when the chain is unverified at the pure hint level", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: workflowRunId,
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: fallbackWake,
      wakeRef: null,
    })).toBe(true);
  });

  it("treats a verified adapter_fallback wake without a step identity as context-only", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: workflowRunId,
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      adapterFallbackCloseoutVerified: true,
      wake: fallbackWake,
      wakeRef: null,
    })).toBe(false);
  });

  it("keeps a verified adapter_fallback wake with a workflowRunId fail-closed at the pure hint level", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: workflowRunId,
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      adapterFallbackCloseoutVerified: true,
      wake: { ...fallbackWake, workflowRunId },
      wakeRef: null,
    })).toBe(true);
  });
});

describe("forged closeout ancestry stays workflow execution", () => {
  it("rejects a parent run of another issue", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run", { issueId: "issue-2" })])).resolves.toBe(true);
  });

  it("rejects a parent run of another agent", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run", { agentId: "agent-2" })])).resolves.toBe(true);
  });

  it("rejects a parent run of another company", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run", { companyId: "company-2" })])).resolves.toBe(true);
  });

  it("rejects a parent run with another context workflowRunId", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run", {
      contextSnapshot: {
        source: "mission_supervision_closeout",
        wakeReason: "mission_terminal_run_closeout",
        workflowRunId: "workflow-run-2",
      },
    })])).resolves.toBe(true);
  });

  it("rejects a parent that is not a mission closeout run", async () => {
    await expect(classifyCloseoutChild([intermediateRun("child-run", "issue_assigned", null)])).resolves.toBe(true);
  });

  it("rejects a parent without the mission supervision closeout source", async () => {
    await expect(classifyCloseoutChild([closeoutRun("child-run", {
      contextSnapshot: { source: "issue_wakeup", wakeReason: "mission_terminal_run_closeout", workflowRunId },
    })])).resolves.toBe(true);
  });
});

describe("closeout retryOfRunId chain rule", () => {
  it("verifies an adapter_fallback two hops below the closeout run", async () => {
    const runs = [
      intermediateRun("child-run", "adapter_fallback", "fallback-1"),
      intermediateRun("fallback-1", "adapter_fallback", "closeout-1"),
      closeoutRun("closeout-1"),
    ];
    await expect(classifyCloseoutChild(runs)).resolves.toBe(false);
  });

  it("verifies a process_lost_retry of an adapter_fallback through the chain", async () => {
    const runs = [
      intermediateRun("child-run", "process_lost_retry", "fallback-1"),
      intermediateRun("fallback-1", "adapter_fallback", "closeout-1"),
      closeoutRun("closeout-1"),
    ];
    await expect(classifyCloseoutChild(runs, {
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId,
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
    })).resolves.toBe(false);
  });

  it("verifies a provider_403_retry intermediate hop using the real ladder shape (empty column, context anchor)", async () => {
    const runs = [
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: provider403AnchorId }),
      closeoutRun(provider403AnchorId),
    ];
    await expect(classifyCloseoutChild(runs)).resolves.toBe(false);
  });

  it("verifies a provider_403_retry hop whose column and context anchor agree", async () => {
    const runs = [
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", provider403AnchorId, { retryOfRunId: provider403AnchorId }),
      closeoutRun(provider403AnchorId),
    ];
    await expect(classifyCloseoutChild(runs)).resolves.toBe(false);
  });

  it("verifies a process_lost_retry child after a provider_403_retry context-anchor hop", async () => {
    const runs = [
      intermediateRun("child-run", "process_lost_retry", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: provider403AnchorId }),
      closeoutRun(provider403AnchorId),
    ];
    await expect(classifyCloseoutChild(runs, {
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId,
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
    })).resolves.toBe(false);
  });

  it("rejects a retry chain whose intermediate wake reason is not allowed", async () => {
    const runs = [
      intermediateRun("child-run", "adapter_fallback", "foreign-1"),
      intermediateRun("foreign-1", "issue_assigned", "closeout-1"),
      closeoutRun("closeout-1"),
    ];
    await expect(classifyCloseoutChild(runs)).resolves.toBe(true);
  });

  it("rejects a chain that never reaches a closeout (missing parent)", async () => {
    await expect(classifyCloseoutChild([])).resolves.toBe(true);
  });

  it("rejects a cycle", async () => {
    const runs = [
      intermediateRun("a", "adapter_fallback", "b"),
      intermediateRun("b", "adapter_fallback", "a"),
    ];
    await expect(classifyCloseoutChild(runs, { retryOfRunId: "a" })).resolves.toBe(true);
  });

  it("verifies a chain of seven intermediates before the closeout", async () => {
    const runs: RunRow[] = [intermediateRun("child-run", "adapter_fallback", "i1")];
    for (let index = 1; index <= 5; index += 1) {
      runs.push(intermediateRun(`i${index}`, "adapter_fallback", `i${index + 1}`));
    }
    runs.push(intermediateRun("i6", "adapter_fallback", "closeout-1"));
    runs.push(closeoutRun("closeout-1"));
    await expect(classifyCloseoutChild(runs)).resolves.toBe(false);
  });

  it("rejects a chain that reaches the closeout only after the eight-hop bound", async () => {
    const runs: RunRow[] = [intermediateRun("child-run", "adapter_fallback", "i1")];
    for (let index = 1; index <= 6; index += 1) {
      runs.push(intermediateRun(`i${index}`, "adapter_fallback", `i${index + 1}`));
    }
    runs.push(intermediateRun("i7", "adapter_fallback", "closeout-1"));
    runs.push(closeoutRun("closeout-1"));
    await expect(classifyCloseoutChild(runs)).resolves.toBe(true);
  });
});

describe("provider_403_retry context anchor stays fail-closed", () => {
  const ladderRuns = (anchor: RunRow): RunRow[] => [
    intermediateRun("child-run", "adapter_fallback", provider403HopId),
    intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: provider403AnchorId }),
    anchor,
  ];

  it("rejects a context anchor of another company", async () => {
    await expect(classifyCloseoutChild(
      ladderRuns(closeoutRun(provider403AnchorId, { companyId: "company-2" })),
    )).resolves.toBe(true);
  });

  it("rejects a context anchor of another agent", async () => {
    await expect(classifyCloseoutChild(
      ladderRuns(closeoutRun(provider403AnchorId, { agentId: "agent-2" })),
    )).resolves.toBe(true);
  });

  it("rejects a context anchor of another issue", async () => {
    await expect(classifyCloseoutChild(
      ladderRuns(closeoutRun(provider403AnchorId, { issueId: "issue-2" })),
    )).resolves.toBe(true);
  });

  it("rejects a context anchor with another context workflowRunId", async () => {
    await expect(classifyCloseoutChild(
      ladderRuns(closeoutRun(provider403AnchorId, {
        contextSnapshot: {
          source: "mission_supervision_closeout",
          wakeReason: "mission_terminal_run_closeout",
          workflowRunId: "workflow-run-2",
        },
      })),
    )).resolves.toBe(true);
  });

  it("rejects a missing anchor run", async () => {
    await expect(classifyCloseoutChild([
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: provider403AnchorId }),
    ])).resolves.toBe(true);
  });

  it("rejects malformed context anchor text", async () => {
    await expect(classifyCloseoutChild([
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: "not-a-run-id" }),
      closeoutRun(provider403AnchorId),
    ])).resolves.toBe(true);
  });

  it("rejects a cycle through the context anchor", async () => {
    const a = "aaaa0000-0000-4000-8000-00000000000a";
    const b = "bbbb0000-0000-4000-8000-00000000000b";
    await expect(classifyCloseoutChild([
      intermediateRun("child-run", "adapter_fallback", a),
      intermediateRun(a, "provider_403_retry", null, { retryOfRunId: b }),
      intermediateRun(b, "provider_403_retry", null, { retryOfRunId: a }),
    ])).resolves.toBe(true);
  });

  it("rejects a provider_403_retry hop whose column and context anchor differ", async () => {
    await expect(classifyCloseoutChild([
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "provider_403_retry", "cccc0000-0000-4000-8000-00000000000c", { retryOfRunId: provider403AnchorId }),
      closeoutRun(provider403AnchorId),
    ])).resolves.toBe(true);
  });

  it("rejects an anchor run whose context source is not the mission supervision closeout", async () => {
    await expect(classifyCloseoutChild(
      ladderRuns(closeoutRun(provider403AnchorId, {
        contextSnapshot: { source: "issue_wakeup", wakeReason: "mission_terminal_run_closeout", workflowRunId },
      })),
    )).resolves.toBe(true);
  });

  it("rejects a context anchor that is a number or an object", async () => {
    for (const badAnchor of [12345, { runId: provider403AnchorId }]) {
      await expect(classifyCloseoutChild([
        intermediateRun("child-run", "adapter_fallback", provider403HopId),
        intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: badAnchor }),
        closeoutRun(provider403AnchorId),
      ])).resolves.toBe(true);
    }
  });

  it("keeps the column as the only source for another wake reason (empty column with a context value)", async () => {
    await expect(classifyCloseoutChild([
      intermediateRun("child-run", "adapter_fallback", provider403HopId),
      intermediateRun(provider403HopId, "adapter_fallback", null, { retryOfRunId: provider403AnchorId }),
      closeoutRun(provider403AnchorId),
    ])).resolves.toBe(true);
  });
});

describe("closeout settlement wake exception", () => {
  const closeoutWake = {
    reason: "mission_terminal_run_closeout",
    requestKind: "mission_terminal_run_closeout",
    workflowRunId,
    workflowStepRunId: null,
    workflowExecutionGeneration: null,
  };
  const retryWake = {
    reason: "process_lost_retry",
    requestKind: "process_lost_retry",
    workflowRunId,
    workflowStepRunId: null,
    workflowExecutionGeneration: null,
  };

  function settlementRun(overrides: Record<string, unknown> = {}) {
    return {
      companyId,
      agentId,
      issueId,
      retryOfRunId: null,
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextSnapshot: {
        source: "mission_supervision_closeout",
        wakeReason: "mission_terminal_run_closeout",
        workflowRunId,
      },
      ...overrides,
    };
  }

  it("exempts a closeout run whose wake carries the context workflow run id", async () => {
    await expect(isExemptCloseoutSettlementWake(chainDb([]), settlementRun(), closeoutWake)).resolves.toBe(true);
  });

  it("exempts a verified process_lost_retry closeout child", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([closeoutRun("parent-run")]),
      settlementRun({ retryOfRunId: "parent-run", contextSnapshot: {
        source: "mission_supervision_closeout", wakeReason: "process_lost_retry", workflowRunId,
      } }),
      retryWake,
    )).resolves.toBe(true);
  });

  it("exempts a verified process_lost_retry child after a provider_403_retry context-anchor hop", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([
        intermediateRun(provider403HopId, "provider_403_retry", null, { retryOfRunId: provider403AnchorId }),
        closeoutRun(provider403AnchorId),
      ]),
      settlementRun({ retryOfRunId: provider403HopId, contextSnapshot: {
        source: "mission_supervision_closeout", wakeReason: "process_lost_retry", workflowRunId,
      } }),
      retryWake,
    )).resolves.toBe(true);
  });

  it("does not exempt a wake whose workflowRunId differs from the context", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun(), { ...closeoutWake, workflowRunId: "workflow-run-2" },
    )).resolves.toBe(false);
  });

  it("does not exempt a run without the closeout context source", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]),
      settlementRun({ contextSnapshot: { source: "issue_wakeup", wakeReason: "mission_terminal_run_closeout", workflowRunId } }),
      closeoutWake,
    )).resolves.toBe(false);
  });

  it("does not exempt a run or wake that carries a step id or generation", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun({ workflowStepRunId: "step-1" }), closeoutWake,
    )).resolves.toBe(false);
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun({ workflowExecutionGeneration: 2 }), closeoutWake,
    )).resolves.toBe(false);
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun({ contextSnapshot: {
        source: "mission_supervision_closeout", wakeReason: "mission_terminal_run_closeout",
        workflowRunId, workflowStepRunId: "step-1",
      } }), closeoutWake,
    )).resolves.toBe(false);
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun(), { ...closeoutWake, workflowStepRunId: "step-1" },
    )).resolves.toBe(false);
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]), settlementRun(), { ...closeoutWake, workflowExecutionGeneration: 1 },
    )).resolves.toBe(false);
  });

  it("does not exempt a genuine workflow step wake", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([]),
      settlementRun(),
      { reason: "workflow_step_runnable", requestKind: "workflow_step_runnable", workflowRunId, workflowStepRunId: null, workflowExecutionGeneration: null },
    )).resolves.toBe(false);
  });

  it("does not exempt an unverified process_lost_retry of a non-closeout parent", async () => {
    await expect(isExemptCloseoutSettlementWake(
      chainDb([intermediateRun("parent-run", "issue_assigned", null)]),
      settlementRun({ retryOfRunId: "parent-run", contextSnapshot: {
        source: "mission_supervision_closeout", wakeReason: "process_lost_retry", workflowRunId,
      } }),
      retryWake,
    )).resolves.toBe(false);
  });
});
