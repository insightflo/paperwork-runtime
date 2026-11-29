import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { missionService } from "../services/missions.js";

const loadMissionWorkflowRunDefinitionsMock = vi.hoisted(() => vi.fn());

vi.mock("../services/missions/workflow-run-definitions.js", () => ({
  loadMissionWorkflowRunDefinitions: loadMissionWorkflowRunDefinitionsMock,
}));

type DeferredQuery = {
  chain: Record<string, unknown>;
  resolve: (rows: unknown[]) => void;
};

function createDeferredQuery(): DeferredQuery {
  let resolvePromise!: (rows: unknown[]) => void;
  const promise = new Promise<unknown[]>((resolve) => {
    resolvePromise = resolve;
  });
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
    limit: () => chain,
    offset: () => chain,
    $dynamic: () => chain,
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise };
}

function createFakeDb() {
  const queries: DeferredQuery[] = [];
  const select = vi.fn(() => {
    const query = createDeferredQuery();
    queries.push(query);
    return query.chain;
  });
  return {
    db: { select } as unknown as Db,
    queries,
    select,
  };
}

async function flushQueries() {
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe("HTTP hot routes wave 2 query concurrency", () => {
  beforeEach(() => {
    loadMissionWorkflowRunDefinitionsMock.mockReset();
  });

  it("starts issue label, active-run, and approval-wait reads together while preserving list shape", async () => {
    const { db, queries, select } = createFakeDb();
    const companyId = "00000000-0000-4000-8000-000000000001";
    const issueId = "00000000-0000-4000-8000-000000000002";
    const runId = "00000000-0000-4000-8000-000000000003";
    const agentId = "00000000-0000-4000-8000-000000000004";

    const pending = issueService(db).list(companyId, {
      assigneeAgentId: agentId,
      status: "todo,in_progress,blocked",
    });

    expect(select).toHaveBeenCalledTimes(1);
    queries[0]?.resolve([
      {
        id: issueId,
        companyId,
        identifier: "W2-1",
        title: "Inbox item",
        status: "todo",
        priority: "high",
        projectId: null,
        goalId: null,
        parentId: null,
        originKind: "manual",
        hiddenAt: null,
        executionRunId: runId,
        createdAt: new Date("2026-11-30T00:00:00Z"),
        updatedAt: new Date("2026-11-30T00:00:00Z"),
      },
    ]);
    await flushQueries();

    expect(select).toHaveBeenCalledTimes(5);
    queries[1]?.resolve([]);
    queries[2]?.resolve([
      {
        id: runId,
        status: "running",
        agentId,
        invocationSource: "assignment",
        triggerDetail: null,
        startedAt: new Date("2026-11-30T00:01:00Z"),
        finishedAt: null,
        createdAt: new Date("2026-11-30T00:00:30Z"),
      },
    ]);
    queries[3]?.resolve([]);
    queries[4]?.resolve([]);

    const result = await pending;
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: issueId,
      description: null,
      labels: [],
      labelIds: [],
      activeRun: {
        id: runId,
        status: "running",
      },
      waitingOnOperatorApproval: {
        waiting: false,
        operatorDecisionIds: [],
        approvalIds: [],
      },
    });
  });

  it("starts independent mission workflow-run reads together and keeps the response projection", async () => {
    const { db, queries, select } = createFakeDb();
    const companyId = "00000000-0000-4000-8000-000000000011";
    const missionId = "00000000-0000-4000-8000-000000000012";
    const workflowId = "00000000-0000-4000-8000-000000000013";
    const runId = "00000000-0000-4000-8000-000000000014";
    const stepRunId = "00000000-0000-4000-8000-000000000015";
    const issueId = "00000000-0000-4000-8000-000000000016";
    const ownerAgentId = "00000000-0000-4000-8000-000000000017";

    const definitionRows = [
      {
        run: {
          id: runId,
          workflowId,
          companyId,
          missionId,
          triggeredBy: "system",
          status: "running",
          error: null,
          startedAt: new Date("2026-11-30T00:02:00Z"),
          completedAt: null,
          createdAt: new Date("2026-11-30T00:01:00Z"),
          updatedAt: new Date("2026-11-30T00:02:00Z"),
          metadata: {},
        },
        workflowName: "Launch Workflow",
        workflowSteps: [],
      },
    ];
    let resolveDefinitions!: (rows: unknown[]) => void;
    const definitionsPromise = new Promise<unknown[]>((resolve) => {
      resolveDefinitions = resolve;
    });
    loadMissionWorkflowRunDefinitionsMock.mockReturnValue(definitionsPromise);

    const pending = missionService(db).listWorkflowRuns(missionId);
    expect(select).toHaveBeenCalledTimes(1);

    queries[0]?.resolve([{ id: missionId, companyId }]);
    await flushQueries();
    expect(select).toHaveBeenCalledTimes(3);

    resolveDefinitions(definitionRows);
    queries[1]?.resolve([{ id: ownerAgentId, name: "Workflow Owner" }]);
    queries[2]?.resolve([]);
    await flushQueries();
    expect(select).toHaveBeenCalledTimes(4);

    queries[3]?.resolve([
      {
        id: stepRunId,
        workflowRunId: runId,
        stepId: "draft",
        issueId,
        status: "running",
        startedAt: new Date("2026-11-30T00:02:00Z"),
        completedAt: null,
        iterationIndex: 0,
        metadata: null,
      },
    ]);
    await flushQueries();
    expect(select).toHaveBeenCalledTimes(6);

    queries[4]?.resolve([
      {
        id: issueId,
        identifier: "W2-7",
        title: "Draft mission brief",
        status: "in_progress",
        assigneeAgentId: ownerAgentId,
      },
    ]);
    queries[5]?.resolve([]);

    const result = await pending;
    expect(loadMissionWorkflowRunDefinitionsMock).toHaveBeenCalledWith(db, companyId, missionId);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      id: runId,
      missionId,
      workflowName: "Launch Workflow",
    });
    expect(result[0]?.steps).toEqual([
      expect.objectContaining({
        stepId: "draft",
        issueId,
        issue: expect.objectContaining({
          id: issueId,
          identifier: "W2-7",
          title: "Draft mission brief",
          status: "in_progress",
          assigneeAgentId: ownerAgentId,
        }),
        workProducts: [],
      }),
    ]);
  });
});
