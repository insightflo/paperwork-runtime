import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { dashboardService } from "../services/dashboard.js";
import { issueService } from "../services/issues.js";
import { loadMissionRuntimeSnapshot } from "../services/missions/mission-runtime-snapshot.js";
import { resumableRunSignals } from "../services/missions/resume-signals.js";
import { loadRevisionBoardWait } from "../services/missions/revision-board-wait.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";

type DeferredQuery = {
  chain: Record<string, unknown>;
  resolve: (rows: unknown[]) => void;
  reject: (error: unknown) => void;
  limitValues: number[];
};

function createDeferredQuery(): DeferredQuery {
  let resolvePromise!: (rows: unknown[]) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<unknown[]>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const limitValues: number[] = [];
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
    limit: (value: number) => {
      limitValues.push(value);
      return chain;
    },
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise, reject: rejectPromise, limitValues };
}

function createFakeDb() {
  const queries: DeferredQuery[] = [];
  const makeQuery = () => {
    const query = createDeferredQuery();
    queries.push(query);
    return query.chain;
  };
  const select = vi.fn(makeQuery);
  const selectDistinctOn = vi.fn(makeQuery);
  return {
    db: { select, selectDistinctOn } as unknown as Db,
    queries,
    select,
    selectDistinctOn,
  };
}

function resolveAll(queries: DeferredQuery[], rows: unknown[] = []) {
  for (const query of queries.splice(0)) query.resolve(rows);
}


function createSidebarApp(db: Db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      source: "local_implicit",
      userId: "local-operator",
    } as typeof req.actor;
    next();
  });
  app.use("/api", sidebarBadgeRoutes(db));
  return app;
}

describe("hot read route query concurrency", () => {
  it("starts sidebar approval and latest-run reads together without changing badge counts", async () => {
    const { db, queries, select, selectDistinctOn } = createFakeDb();

    const pending = sidebarBadgeService(db).get("company-1");

    expect(select).toHaveBeenCalledTimes(1);
    expect(selectDistinctOn).toHaveBeenCalledTimes(1);
    queries[0]?.resolve([{ count: 2 }]);
    queries[1]?.resolve([
      { runStatus: "failed" },
      { runStatus: "succeeded" },
      { runStatus: "timed_out" },
    ]);

    await expect(pending).resolves.toEqual({
      inbox: 4,
      approvals: 2,
      failedRuns: 2,
      joinRequests: 0,
    });
  });

  it("preserves the sidebar badge response shape while overlapping route reads", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = new Promise((resolve, reject) => {
      request(createSidebarApp(db))
        .get("/api/companies/company-1/sidebar-badges")
        .end((err, res) => (err ? reject(err) : resolve(res)));
    });
    for (let attempt = 0; attempt < 50 && select.mock.calls.length < 5; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(select.mock.calls.length).toBeGreaterThanOrEqual(5);
    queries[0]?.resolve([{ count: 2 }]);
    queries[1]?.resolve([
      { runStatus: "failed" },
      { runStatus: "timed_out" },
    ]);
    queries[2]?.resolve([{ budgetMonthlyCents: 1000 }]);
    queries[3]?.resolve([{ count: 1 }]);
    queries[4]?.resolve([{ monthSpend: 812 }]);
    queries[5]?.resolve([{ count: 3 }]);

    const res = (await pending) as { status: number; body: unknown };
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      inbox: 8,
      approvals: 2,
      failedRuns: 2,
      joinRequests: 3,
    });
  });

  it("starts narrow sidebar alert reads together and preserves utilization rounding", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = dashboardService(db).sidebarAlertInputs("company-1");

    expect(select).toHaveBeenCalledTimes(3);
    queries[0]?.resolve([{ budgetMonthlyCents: 1000 }]);
    queries[1]?.resolve([{ count: 2 }]);
    queries[2]?.resolve([{ monthSpend: 812 }]);

    await expect(pending).resolves.toEqual({
      agentErrorCount: 2,
      monthBudgetCents: 1000,
      monthUtilizationPercent: 81.2,
    });
  });

  it("starts independent mission runtime snapshot reads before awaiting them", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = loadMissionRuntimeSnapshot(db, {
      companyId: "company-1",
      missionId: "mission-1",
    });

    expect(select.mock.calls.length).toBeGreaterThanOrEqual(7);
    resolveAll(queries);

    await expect(pending).resolves.toMatchObject({
      missionId: "mission-1",
      dag: { workflowRuns: [], stepRuns: [] },
      loop: { transitionEvents: [] },
      queue: { wakeupRequests: [] },
      runs: { heartbeatRuns: [] },
      domain: { planSubmissions: [], planQaVerdicts: [], planArtifacts: [] },
      comments: { recentComments: [], controlSource: "display_only" },
      operatorGuidance: { resumableRuns: [], revisionBoardWaitReady: false },
      legacyFallbackDiagnostics: [],
    });
  });

  it("batches resumable-run frozen definitions and registry reads after the failed-run scan", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = resumableRunSignals(db, "company-1", "mission-1");

    expect(select).toHaveBeenCalledTimes(1);
    queries[0]?.resolve([{ id: "run-1" }, { id: "run-2" }]);
    for (let attempt = 0; attempt < 50 && select.mock.calls.length < 3; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(select).toHaveBeenCalledTimes(3);
    queries[1]?.resolve([]);
    queries[2]?.resolve([]);
    await expect(pending).resolves.toEqual([]);
  });

  it("starts revision board mission and active-plan reads together", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = loadRevisionBoardWait(db, "company-1", "mission-1");

    expect(select).toHaveBeenCalledTimes(2);
    queries[0]?.resolve([]);
    queries[1]?.resolve([]);
    await expect(pending).resolves.toBeNull();
  });

  it("starts comment-list and redaction-setting reads together", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = issueService(db).listComments("issue-1", {});

    expect(select).toHaveBeenCalledTimes(2);
    queries[0]?.resolve([{ id: "comment-1", issueId: "issue-1", body: "hello" }]);
    queries[1]?.resolve([{ general: { censorUsernameInLogs: false } }]);
    await expect(pending).resolves.toEqual([
      expect.objectContaining({ id: "comment-1", issueId: "issue-1", body: "hello" }),
    ]);
  });

  it("starts single-comment and redaction-setting reads together", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = issueService(db).getComment("comment-1");

    expect(select).toHaveBeenCalledTimes(2);
    queries[0]?.resolve([{ general: { censorUsernameInLogs: false } }]);
    queries[1]?.resolve([{ id: "comment-1", issueId: "issue-1", body: "hello" }]);
    await expect(pending).resolves.toMatchObject({ id: "comment-1", issueId: "issue-1", body: "hello" });
  });

  it("keeps missing-issue not-found ahead of redaction-setting failures when adding comments", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = issueService(db).addComment("missing-issue", "hello", {});

    expect(select).toHaveBeenCalledTimes(2);
    queries[0]?.reject(new Error("settings unavailable"));
    queries[1]?.resolve([]);
    await expect(pending).rejects.toMatchObject({ status: 404, message: "Issue not found" });
  });
  it("uses explicit runtime snapshot projections and bounded rows", async () => {
    const { db, queries, select } = createFakeDb();

    const pending = loadMissionRuntimeSnapshot(db, {
      companyId: "company-1",
      missionId: "mission-1",
    });
    const firstQueries = [...queries];
    queries.splice(0);
    const initialSelectCallCount = select.mock.calls.length;

    const workflowRunProjection = select.mock.calls[0]?.[0] as Record<string, unknown>;
    const transitionEventProjection = select.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(Object.keys(workflowRunProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "missionId", "status", "startedAt", "completedAt", "createdAt",
    ]));
    expect(Object.keys(workflowRunProjection)).toContain("metadata");
    expect(Object.keys(transitionEventProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "missionId", "workflowRunId", "workflowStepRunId", "heartbeatRunId",
      "eventType", "layer", "decision", "verdict", "reason", "reasonCode", "createdAt",
    ]));
    expect(Object.keys(transitionEventProjection)).toContain("payload");
    expect(firstQueries[0]?.limitValues).toEqual([100]);
    expect(firstQueries[1]?.limitValues).toEqual([200]);
    expect(firstQueries[2]?.limitValues).toEqual([200]);
    expect(firstQueries[4]?.limitValues).toEqual([100]);
    expect(firstQueries[5]?.limitValues).toEqual([100]);
    expect(firstQueries[6]?.limitValues).toEqual([100]);

    firstQueries[0]?.resolve([{ id: "run-1" }]);
    firstQueries[1]?.resolve([]);
    firstQueries[2]?.resolve([]);
    firstQueries[3]?.resolve([{ id: "issue-1" }]);
    for (const query of firstQueries.slice(4)) query.resolve([]);
    for (let attempt = 0; attempt < 10 && queries.length < 3; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(queries).toHaveLength(3);
    const dependentSelects = select.mock.calls.slice(initialSelectCallCount);
    expect(dependentSelects).toHaveLength(3);
    const stepRunProjection = dependentSelects[0]?.[0] as Record<string, unknown>;
    const heartbeatRunProjection = dependentSelects[1]?.[0] as Record<string, unknown>;
    expect(Object.keys(stepRunProjection)).toEqual(expect.arrayContaining([
      "id", "workflowRunId", "stepId", "issueId", "status", "retryCount", "executionGeneration",
      "lastDispatchAcceptedAt", "lastDispatchErrorAt", "lastDispatchErrorSummary", "startedAt", "completedAt",
    ]));
    expect(Object.keys(stepRunProjection)).not.toContain("metadata");
    expect(Object.keys(heartbeatRunProjection)).toEqual(expect.arrayContaining([
      "id", "companyId", "agentId", "issueId", "status", "startedAt", "finishedAt", "error",
      "exitCode", "signal", "errorCode", "logStore", "logRef", "logBytes", "createdAt", "updatedAt",
    ]));
    for (const omitted of ["usageJson", "resultJson", "stdoutExcerpt", "stderrExcerpt", "contextSnapshot"]) {
      expect(Object.keys(heartbeatRunProjection)).not.toContain(omitted);
    }
    expect(queries[0]?.limitValues).toEqual([500]);
    expect(queries[1]?.limitValues).toEqual([200]);
    expect(queries[2]?.limitValues).toEqual([50]);

    resolveAll(queries);
    await expect(pending).resolves.toMatchObject({
      missionId: "mission-1",
      comments: { controlSource: "display_only" },
    });
  });

});
