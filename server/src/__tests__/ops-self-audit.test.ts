// BOT-MEM-1D: read-only ops/self-audit snapshot — real embedded PostgreSQL (no drizzle-orm/@paperwork/db mocks).
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, projects, type Db } from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import { dashboardRoutes } from "../routes/dashboard.js";
import {
  opsSelfAuditService,
  parseSelfAuditWindowHours,
  SELF_AUDIT_DEFAULT_WINDOW_HOURS,
  SELF_AUDIT_MAX_WINDOW_HOURS,
  SELF_AUDIT_WIKI_FRESHNESS_DAYS,
} from "../services/ops-self-audit.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

type Ids = { companyId: string; agentId: string; projectId: string };

describe("parseSelfAuditWindowHours", () => {
  it("defaults omitted/empty and accepts strict integers in 1..168", () => {
    expect(SELF_AUDIT_DEFAULT_WINDOW_HOURS).toBe(24);
    expect(SELF_AUDIT_MAX_WINDOW_HOURS).toBe(168);
    expect(SELF_AUDIT_WIKI_FRESHNESS_DAYS).toBe(14);
    expect(parseSelfAuditWindowHours(undefined)).toBe(24);
    expect(parseSelfAuditWindowHours("")).toBe(24);
    expect(parseSelfAuditWindowHours("1")).toBe(1);
    expect(parseSelfAuditWindowHours("168")).toBe(168);
    expect(parseSelfAuditWindowHours(48)).toBe(48);
  });

  it.each(["abc", "0", "169", "12.5", "-1", " 5", "1e1", ["24", "48"], 0, 12.5, null, {}])(
    "rejects %j with 400",
    (raw) => {
      expect(() => parseSelfAuditWindowHours(raw)).toThrowError(
        expect.objectContaining({ status: 400, message: "windowHours must be an integer between 1 and 168" }),
      );
    },
  );
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping ops-self-audit DB tests: ${support.reason ?? "unsupported"}`);

describeDb("ops self-audit snapshot (embedded PostgreSQL)", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const run = (q: ReturnType<typeof sql>) => db.execute(q);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("ops-self-audit-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompany(): Promise<Ids> {
    const ids = { companyId: randomUUID(), agentId: randomUUID(), projectId: randomUUID() };
    await db.insert(companies).values({ id: ids.companyId, name: "Audit Co", issuePrefix: randomUUID(), requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: ids.agentId, companyId: ids.companyId, name: "Auditor", status: "active" });
    await db.insert(projects).values({ id: ids.projectId, companyId: ids.companyId, name: "Audit Project" });
    return ids;
  }

  const pattern = (c: string, title: string, status = "active", supersededBy: string | null = null, id = randomUUID()) =>
    run(sql`INSERT INTO company_knowledge_patterns (id, company_id, kind, title, summary, source, status, superseded_by_id)
            VALUES (${id}, ${c}, 'failure_mode', ${title}, 's', 'operator', ${status}, ${supersededBy})`);
  const wiki = (i: Ids, code: string, status: string, ageDays: number) =>
    run(sql`INSERT INTO agent_wiki_entries (company_id, agent_id, pattern, cause, solution, error_code, status, last_seen_at)
            VALUES (${i.companyId}, ${i.agentId}, 'p', 'c', 's', ${code}, ${status}, now() - make_interval(days => ${ageDays}::int))`);
  const kb = async (c: string) => {
    const id = randomUUID();
    await run(sql`INSERT INTO knowledge_bases (id, company_id, name, type) VALUES (${id}, ${c}, ${`kb-${id}`}, 'static')`);
    return id;
  };
  const node = (c: string, kbId: string, title: string, status = "active", parentId: string | null = null, id = randomUUID()) =>
    run(sql`INSERT INTO knowledge_nodes (id, company_id, kb_id, parent_id, slug, title, status)
            VALUES (${id}, ${c}, ${kbId}, ${parentId}, ${`s-${id}`}, ${title}, ${status})`);
  const routineRun = async (i: Ids, routineId: string, status: string, hoursAgo: number, coalescedInto: string | null = null) => {
    const id = randomUUID();
    await run(sql`INSERT INTO routine_runs (id, company_id, routine_id, source, status, triggered_at, coalesced_into_run_id)
                  VALUES (${id}, ${i.companyId}, ${routineId}, 'manual', ${status}, now() - make_interval(hours => ${hoursAgo}::int), ${coalescedInto})`);
    return id;
  };
  const newRoutine = async (i: Ids) => {
    const id = randomUUID();
    await run(sql`INSERT INTO routines (id, company_id, project_id, title, assignee_agent_id) VALUES (${id}, ${i.companyId}, ${i.projectId}, 'R', ${i.agentId})`);
    return id;
  };
  const beat = (i: Ids, o: { status: string; lease?: "past" | "future"; startedMinAgo?: number; createdMinAgo?: number; code?: string }) =>
    run(sql`INSERT INTO heartbeat_runs (company_id, agent_id, status, error_code, started_at, created_at, executor_owner_lease_expires_at)
            VALUES (${i.companyId}, ${i.agentId}, ${o.status}, ${o.code ?? null},
              ${o.startedMinAgo === undefined ? null : sql`now() - make_interval(mins => ${o.startedMinAgo}::int)`},
              now() - make_interval(mins => ${o.createdMinAgo ?? 0}::int),
              ${o.lease === "past" ? sql`now() - interval '5 minutes'` : o.lease === "future" ? sql`now() + interval '1 hour'` : null})`);

  const app = (actor: Record<string, unknown>) => {
    const a = express();
    a.use((req, _res, next) => { (req as any).actor = actor; next(); });
    a.use("/api", dashboardRoutes(db));
    a.use(errorHandler);
    return a;
  };
  const board = (companyIds: string[]) => ({ type: "board", userId: "u1", companyIds, source: "session", isInstanceAdmin: false });

  it("clean company is healthy with zero counters and default window", async () => {
    const i = await seedCompany();
    const snap = await opsSelfAuditService(db).snapshot(i.companyId);
    expect(snap).toMatchObject({ companyId: i.companyId, windowHours: 24, wikiFreshnessDays: 14, healthy: true });
    expect(Number.isNaN(Date.parse(snap.generatedAt))).toBe(false);
    expect(snap.memory).toEqual({
      knowledgePatterns: { activeCount: 0, draftCount: 0, supersededCount: 0, duplicateActiveTitleGroups: 0 },
      agentWiki: { activeCount: 0, resolvedCount: 0, staleActiveCount: 0 },
      knowledgeNodes: { activeCount: 0, retiredCount: 0, duplicateActiveTitleGroups: 0, orphanParentCount: 0 },
    });
    expect(snap.routines).toEqual({ failedInWindow: 0, coalescedInWindow: 0 });
    expect(snap.heartbeats).toEqual({ stuckRunningCount: 0, contextBudgetExceededInWindow: 0 });
  });

  it("counts anomalies, handles NULL/empty edges and isolates other companies", async () => {
    const a = await seedCompany();
    const b = await seedCompany();
    const first = randomUUID();
    await pattern(a.companyId, " Duplicate Title ", "active", null, first);
    await pattern(a.companyId, "duplicate title");
    await pattern(a.companyId, "");
    await pattern(a.companyId, "");
    await pattern(a.companyId, "Draft P", "draft");
    await pattern(a.companyId, "Old", "retired", first);
    await wiki(a, "stale", "active", 20);
    await wiki(a, "fresh", "active", 1);
    await wiki(a, "done", "resolved", 30);
    const kb1 = await kb(a.companyId);
    const kb2 = await kb(a.companyId);
    const retiredParent = randomUUID();
    await node(a.companyId, kb1, "Dup");
    await node(a.companyId, kb1, " dup ");
    await node(a.companyId, kb2, "dup");
    await node(a.companyId, kb1, "Gone", "retired", null, retiredParent);
    await node(a.companyId, kb1, "Child", "active", retiredParent);
    const routineA = await newRoutine(a);
    const failed = await routineRun(a, routineA, "failed", 1);
    await routineRun(a, routineA, "failed", 48);
    await routineRun(a, routineA, "coalesced", 2, failed);
    await beat(a, { status: "running", lease: "past", startedMinAgo: 5 });
    await beat(a, { status: "running", createdMinAgo: 120 });
    await beat(a, { status: "running", createdMinAgo: 1 });
    await beat(a, { status: "running", lease: "future", startedMinAgo: 600 });
    await beat(a, { status: "failed", code: "context_budget_exceeded", createdMinAgo: 60 });
    await beat(a, { status: "failed", code: "context_budget_exceeded", createdMinAgo: 60 * 72 });
    // second company carries its own anomalies that must never leak into company A.
    await pattern(b.companyId, "x"); await pattern(b.companyId, "x");
    await routineRun(b, await newRoutine(b), "failed", 1);
    await beat(b, { status: "running", createdMinAgo: 500 });

    const snap = await opsSelfAuditService(db).snapshot(a.companyId, { windowHours: 24 });
    expect(snap.memory.knowledgePatterns).toEqual({ activeCount: 4, draftCount: 1, supersededCount: 1, duplicateActiveTitleGroups: 1 });
    expect(snap.memory.agentWiki).toEqual({ activeCount: 2, resolvedCount: 1, staleActiveCount: 1 });
    expect(snap.memory.knowledgeNodes).toEqual({ activeCount: 4, retiredCount: 1, duplicateActiveTitleGroups: 1, orphanParentCount: 1 });
    expect(snap.routines).toEqual({ failedInWindow: 1, coalescedInWindow: 1 });
    expect(snap.heartbeats).toEqual({ stuckRunningCount: 2, contextBudgetExceededInWindow: 1 });
    expect(snap.healthy).toBe(false);
    const wide = await opsSelfAuditService(db).snapshot(a.companyId, { windowHours: 168 });
    expect(wide.routines.failedInWindow).toBe(2);
    expect(wide.heartbeats.contextBudgetExceededInWindow).toBe(2);
    const other = await opsSelfAuditService(db).snapshot(b.companyId);
    expect(other.routines.failedInWindow).toBe(1);
    expect(other.heartbeats.stuckRunningCount).toBe(1);
    expect(other.memory.knowledgePatterns.duplicateActiveTitleGroups).toBe(1);
  });

  it("advisory counters alone keep healthy true", async () => {
    const i = await seedCompany();
    const live = randomUUID();
    await pattern(i.companyId, "Draft", "draft");
    await pattern(i.companyId, "New", "active", null, live);
    await pattern(i.companyId, "Old", "retired", live);
    await wiki(i, "stale", "active", 30);
    await wiki(i, "done", "closed", 30);
    await node(i.companyId, await kb(i.companyId), "Retired", "retired");
    const routineId = await newRoutine(i);
    await routineRun(i, routineId, "coalesced", 1, await routineRun(i, routineId, "completed", 1));
    const snap = await opsSelfAuditService(db).snapshot(i.companyId);
    expect(snap.memory.agentWiki.staleActiveCount).toBe(1);
    expect(snap.memory.knowledgePatterns.supersededCount).toBe(1);
    expect(snap.healthy).toBe(true);
  });

  it.each([
    ["stuckRunningCount", (i: Ids) => beat(i, { status: "running", createdMinAgo: 90 })],
    ["contextBudgetExceededInWindow", (i: Ids) => beat(i, { status: "failed", code: "context_budget_exceeded" })],
    ["failedInWindow", async (i: Ids) => { await routineRun(i, await newRoutine(i), "failed", 1); }],
    ["patterns.duplicateActiveTitleGroups", async (i: Ids) => { await pattern(i.companyId, "A"); await pattern(i.companyId, " a "); }],
    ["nodes.duplicateActiveTitleGroups", async (i: Ids) => { const k = await kb(i.companyId); await node(i.companyId, k, "N"); await node(i.companyId, k, "n"); }],
    ["orphanParentCount", async (i: Ids) => { const k = await kb(i.companyId); const p = randomUUID(); await node(i.companyId, k, "P", "retired", null, p); await node(i.companyId, k, "C", "active", p); }],
  ])("gate %s flips healthy to false", async (_gate, seed) => {
    const i = await seedCompany();
    await seed(i);
    expect((await opsSelfAuditService(db).snapshot(i.companyId)).healthy).toBe(false);
  });

  it("route enforces auth and strict windowHours validation", async () => {
    const i = await seedCompany();
    const other = await seedCompany();
    const url = `/api/companies/${i.companyId}/ops/self-audit`;
    expect((await request(app({ type: "none" })).get(url)).status).toBe(401);
    expect((await request(app(board([other.companyId]))).get(url)).status).toBe(403);
    expect((await request(app({ type: "agent", agentId: other.agentId, companyId: other.companyId, source: "agent_key" })).get(url)).status).toBe(403);
    const ok = request(app(board([i.companyId])));
    const def = await ok.get(url);
    expect(def.status).toBe(200);
    expect(def.body).toMatchObject({ companyId: i.companyId, windowHours: 24, healthy: true });
    expect((await ok.get(`${url}?windowHours=48`)).body.windowHours).toBe(48);
    for (const q of ["windowHours=abc", "windowHours=0", "windowHours=169", "windowHours=12.5", "windowHours=24&windowHours=48"]) {
      const res = await ok.get(`${url}?${q}`);
      expect([q, res.status]).toEqual([q, 400]);
    }
  });
});
