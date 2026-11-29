import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { dashboardService } from "../services/dashboard.js";
import { loadMissionRuntimeSnapshot } from "../services/missions/mission-runtime-snapshot.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";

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
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
    limit: () => chain,
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise };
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
});
