import type { agents } from "@paperclipai/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const nonEmpty = (value: unknown) =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  const deriveTaskKey = (
    contextSnapshot: Record<string, unknown> | null | undefined,
    payload: Record<string, unknown> | null | undefined,
  ) =>
    nonEmpty(contextSnapshot?.taskKey) ??
    nonEmpty(contextSnapshot?.taskId) ??
    nonEmpty(contextSnapshot?.issueId) ??
    nonEmpty(payload?.taskKey) ??
    nonEmpty(payload?.taskId) ??
    nonEmpty(payload?.issueId);

  return {
    readNonEmptyString: vi.fn(nonEmpty),
    deriveTaskKey: vi.fn(deriveTaskKey),
    resolveAdapterFallbackAttempt: vi.fn(() => 0),
    normalizeAgentNameKey: vi.fn((value: unknown) => nonEmpty(value)?.toLowerCase() ?? null),
    runTaskKey: vi.fn(() => null),
    isSameTaskScope: vi.fn((left: string | null, right: string | null) => left === right),
    writeSkippedRequest: vi.fn(),
    createSkippedWakeWriter: vi.fn(),
    resolveWorkflowExecutionLink: vi.fn(),
    assertMissionRuntimeAcceptsWork: vi.fn(),
  };
});

vi.mock("../services/heartbeat-run-context.js", () => ({
  deriveTaskKey: mocks.deriveTaskKey,
  isSameTaskScope: mocks.isSameTaskScope,
  normalizeAgentNameKey: mocks.normalizeAgentNameKey,
  readNonEmptyString: mocks.readNonEmptyString,
  resolveAdapterFallbackAttempt: mocks.resolveAdapterFallbackAttempt,
  runTaskKey: mocks.runTaskKey,
}));

vi.mock("../services/heartbeat-followup-queue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-followup-queue.js")>();
  return {
    ...actual,
    createSkippedWakeWriter: mocks.createSkippedWakeWriter,
  };
});

vi.mock("../services/heartbeat-finalization/workflow-link.js", () => ({
  resolveWorkflowExecutionLink: mocks.resolveWorkflowExecutionLink,
}));

vi.mock("../services/missions/mission-runtime-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/missions/mission-runtime-manager.js")>();
  return {
    ...actual,
    assertMissionRuntimeAcceptsWork: mocks.assertMissionRuntimeAcceptsWork,
  };
});

import { enqueueHeartbeatWakeup, type HeartbeatEnqueueWakeupDeps } from "../services/heartbeat-enqueue-wakeup.js";

type AgentRow = typeof agents.$inferSelect;

function makeTerminatedAgent(): AgentRow {
  return {
    id: "agent-1",
    companyId: "company-1",
    name: "Wake Agent",
    status: "terminated",
    runtimeConfig: {},
  } as unknown as AgentRow;
}

function createIssueScopeDb(row: { projectId: string | null; missionId: string | null } | null) {
  const selections: Array<Record<string, unknown>> = [];
  const rows = row ? [row] : [];
  const select = vi.fn((selection: Record<string, unknown>) => {
    selections.push(selection);
    return {
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          then<TResult1 = unknown, TResult2 = never>(
            onfulfilled?: ((value: typeof rows) => TResult1 | PromiseLike<TResult1>) | null,
            onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
          ) {
            return Promise.resolve(rows).then(onfulfilled, onrejected);
          },
        })),
      })),
    };
  });
  return { db: { select }, select, selections };
}

function createDeps(db: unknown, agent: AgentRow) {
  const getInvocationBlock = vi.fn(async () => null);
  const deferOperationsMissionIssueToMainExecutor = vi.fn(async () => null);
  const deps = {
    db,
    deferredWakeContextKey: "deferredWakeContext",
    budgets: { getInvocationBlock },
    followupPromotionDeps: {},
    getAgent: vi.fn(async () => agent),
    startNextQueuedRunForAgent: vi.fn(async () => null),
    recordQueueTransitionEvent: vi.fn(async () => undefined),
    resolveSessionBeforeForWakeup: vi.fn(async () => null),
    deferOperationsMissionIssueToMainExecutor,
    connectCorrectionDelivery: vi.fn(async () => ({ kind: "nested_pending", run: null })),
  } as unknown as HeartbeatEnqueueWakeupDeps;
  return { deps, getInvocationBlock, deferOperationsMissionIssueToMainExecutor };
}

describe("enqueueHeartbeatWakeup hot-path reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createSkippedWakeWriter.mockReturnValue(mocks.writeSkippedRequest);
    mocks.writeSkippedRequest.mockResolvedValue(undefined);
    mocks.resolveWorkflowExecutionLink.mockResolvedValue({
      workflowRunId: null,
      workflowStepRunId: null,
      generation: null,
    });
    mocks.assertMissionRuntimeAcceptsWork.mockResolvedValue(undefined);
  });

  it("uses one issue-scope query when project and mission scope are both missing", async () => {
    const scopeDb = createIssueScopeDb({ projectId: "project-1", missionId: "mission-1" });
    const agent = makeTerminatedAgent();
    const { deps, getInvocationBlock, deferOperationsMissionIssueToMainExecutor } = createDeps(scopeDb.db, agent);

    const result = await enqueueHeartbeatWakeup(deps, agent.id, {
      source: "assignment",
      reason: "issue_assigned",
      payload: { issueId: "issue-1" },
      contextSnapshot: { issueId: "issue-1", missionId: "   " },
      idempotencyKey: "perf-test:issue-scope",
    });

    expect(result).toBeNull();
    expect(scopeDb.select).toHaveBeenCalledTimes(1);
    expect(Object.keys(scopeDb.selections[0] ?? {})).toEqual(["projectId", "missionId"]);
    expect(mocks.assertMissionRuntimeAcceptsWork).toHaveBeenCalledWith(scopeDb.db, {
      companyId: "company-1",
      missionId: "mission-1",
    });
    expect(deferOperationsMissionIssueToMainExecutor).toHaveBeenCalledWith({
      agent,
      issueId: "issue-1",
      missionId: "mission-1",
    });
    expect(getInvocationBlock).toHaveBeenCalledWith("company-1", "agent-1", {
      issueId: "issue-1",
      projectId: "project-1",
    });
    expect(mocks.writeSkippedRequest).toHaveBeenCalledWith("agent.terminated");
    const whitespaceMissionReads = mocks.readNonEmptyString.mock.calls.filter(([value]) => value === "   ");
    expect(whitespaceMissionReads.length).toBeLessThanOrEqual(2);
  });

  it("does not read issue scope when project and mission are already in the wake context", async () => {
    const scopeDb = createIssueScopeDb({ projectId: "project-1", missionId: "mission-1" });
    const agent = makeTerminatedAgent();
    const { deps, getInvocationBlock } = createDeps(scopeDb.db, agent);

    const result = await enqueueHeartbeatWakeup(deps, agent.id, {
      source: "assignment",
      reason: "issue_assigned",
      payload: { issueId: "issue-1" },
      contextSnapshot: {
        issueId: "issue-1",
        projectId: "project-context",
        missionId: "mission-context",
      },
      idempotencyKey: "perf-test:context-scope",
    });

    expect(result).toBeNull();
    expect(scopeDb.select).not.toHaveBeenCalled();
    expect(mocks.assertMissionRuntimeAcceptsWork).toHaveBeenCalledWith(scopeDb.db, {
      companyId: "company-1",
      missionId: "mission-context",
    });
    expect(getInvocationBlock).toHaveBeenCalledWith("company-1", "agent-1", {
      issueId: "issue-1",
      projectId: "project-context",
    });
    expect(mocks.writeSkippedRequest).toHaveBeenCalledWith("agent.terminated");
  });
});
