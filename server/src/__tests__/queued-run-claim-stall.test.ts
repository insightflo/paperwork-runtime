import type { Db } from "@paperclipai/db";
import { describe, expect, it } from "vitest";
import { classifyWorkflowExecutionHint, hasWorkflowExecutionHint } from "../services/workflow/control-flow/qa-workflow-hint.js";

describe("queued run claim stall regression", () => {
  const companyId = "company-1";
  const agentId = "agent-1";
  const issueId = "issue-1";
  const parentRunId = "parent-run-1";
  const workflowRunId = "workflow-run-1";

  function closeoutLineageDb(parentIssueId: string | null): Db {
    const parent = {
      agentId,
      issueId: parentIssueId,
      contextSnapshot: {
        source: "mission_supervision_closeout",
        wakeReason: "mission_terminal_run_closeout",
        workflowRunId,
      },
    };
    return { select: () => ({ from: () => ({ where: () => ({ limit: async () => [parent] }) }) }) } as unknown as Db;
  }

  async function classifyIssueLineage(childIssueId: string | null, parentIssueId: string | null): Promise<boolean> {
    return classifyWorkflowExecutionHint(closeoutLineageDb(parentIssueId), {
      companyId, agentId, issueId: childIssueId, retryOfRunId: parentRunId,
    }, {
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: workflowRunId,
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId,
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    });
  }

  it("verifies adapter_failed_retry closeout ancestry through the parent run authority", async () => {
    const verified = await classifyWorkflowExecutionHint(closeoutLineageDb(issueId), {
      companyId, agentId, issueId, retryOfRunId: parentRunId,
    }, {
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: workflowRunId,
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: {
        reason: "adapter_failed_retry",
        requestKind: "adapter_failed_retry",
        workflowRunId,
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    });
    expect(verified).toBe(false);
  });

  it("keeps null/null issue lineage fail-closed for inherited process-loss retries", async () => {
    await expect(classifyIssueLineage(null, null)).resolves.toBe(true);
  });

  it("keeps a null child issue fail-closed when the parent issue is present", async () => {
    await expect(classifyIssueLineage(null, issueId)).resolves.toBe(true);
  });

  it("does not treat a mission terminal closeout's context-only workflowRunId as workflow execution scope", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      wake: {
        reason: "mission_terminal_run_closeout",
        requestKind: "mission_terminal_run_closeout",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(false);
  });

  it("does not treat a provider 403 retry's context-only workflowRunId as workflow execution scope", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "4d09d799-099d-4e66-be63-6604a65b8c87",
      contextGeneration: null,
      wake: {
        reason: "provider_403_retry",
        requestKind: "provider_403_retry",
        workflowRunId: "4d09d799-099d-4e66-be63-6604a65b8c87",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(false);
  });

  it("does not treat a verified process_lost_retry context-only workflowRunId inherited from closeout as workflow execution scope", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      inheritedCloseoutRetryVerified: true,
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(false);
  });

  it("does not treat a verified adapter_failed_retry context-only workflowRunId inherited from closeout as workflow execution scope", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      inheritedCloseoutRetryVerified: true,
      wake: {
        reason: "adapter_failed_retry",
        requestKind: "adapter_failed_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(false);
  });

  it("keeps an unverified adapter_failed_retry closeout workflowRunId fail-closed", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: {
        reason: "adapter_failed_retry",
        requestKind: "adapter_failed_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(true);
  });

  it("keeps an unverified process_lost_retry closeout workflowRunId fail-closed", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(true);
  });

  it.each(["adapter_fallback"])(
    "keeps a %s closeout workflowRunId fail-closed",
    (reason) => {
      expect(hasWorkflowExecutionHint({
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
        contextStepRunId: null,
        contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        contextGeneration: null,
        contextSource: "mission_supervision_closeout",
        inheritedCloseoutRetryVerified: true,
        wake: {
          reason,
          requestKind: reason,
          workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
          workflowStepRunId: null,
          workflowExecutionGeneration: null,
        },
        wakeRef: null,
      })).toBe(true);
    },
  );

  it("keeps an inherited closeout retry fail-closed when workflow identity exists", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: "step-1",
      workflowExecutionGeneration: 1,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      contextSource: "mission_supervision_closeout",
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: "step-1",
        workflowExecutionGeneration: 1,
      },
      wakeRef: null,
    })).toBe(true);
  });

  it("keeps a technical retry workflowRunId fail-closed without closeout provenance", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      wake: {
        reason: "process_lost_retry",
        requestKind: "process_lost_retry",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(true);
  });

  it("keeps an ordinary workflowRunId hint fail-closed when it is not the closeout context shape", () => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      wake: {
        reason: "workflow_step_runnable",
        requestKind: "workflow_step_runnable",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
    })).toBe(true);
  });

  it.each([
    ["step run", { workflowStepRunId: "step-1" }],
    ["execution generation", { workflowExecutionGeneration: 2 }],
    ["workflow attempt ref", { wakeRef: { attempt: 1 } }],
  ])("does not broaden the closeout exemption when %s exists", (_label, patch) => {
    expect(hasWorkflowExecutionHint({
      workflowStepRunId: null,
      workflowExecutionGeneration: null,
      contextStepRunId: null,
      contextRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
      contextGeneration: null,
      wake: {
        reason: "mission_terminal_run_closeout",
        requestKind: "mission_terminal_run_closeout",
        workflowRunId: "bd4a7cc0-6a90-476c-ba24-75ae6f506d6a",
        workflowStepRunId: null,
        workflowExecutionGeneration: null,
      },
      wakeRef: null,
      ...patch,
    })).toBe(true);
  });
});
