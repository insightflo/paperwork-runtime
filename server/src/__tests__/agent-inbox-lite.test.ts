import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperwork/db";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import {
  DEFAULT_INBOX_LITE_LIMIT,
  listAgentInboxLite,
  parseInboxLiteLimitQuery,
} from "../services/agent-inbox-lite.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const EXPECTED_KEYS = [
  "activeRun", "goalId", "id", "identifier", "parentId",
  "priority", "projectId", "status", "title", "updatedAt",
];

function createApp(db: ReturnType<typeof createDb>, actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: Record<string, unknown> }).actor = actor;
    next();
  });
  app.use("/api", agentRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("parseInboxLiteLimitQuery", () => {
  it("accepts omitted, boundary, and leading-zero integer strings", () => {
    expect(parseInboxLiteLimitQuery(undefined)).toBe(DEFAULT_INBOX_LITE_LIMIT);
    expect(parseInboxLiteLimitQuery("1")).toBe(1);
    expect(parseInboxLiteLimitQuery("010")).toBe(10);
    expect(parseInboxLiteLimitQuery("100")).toBe(100);
  });

  it("rejects invalid scalar and array inputs with HTTP 400", () => {
    const invalidInputs: unknown[] = ["", "0", "101", "-1", "1.5", " 5", "1e1", "abc", ["10", "20"]];
    for (const raw of invalidInputs) {
      let caught: unknown;
      try {
        parseInboxLiteLimitQuery(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected 400 for ${JSON.stringify(raw)}`).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(400);
    }
  });
});

describeEmbeddedPostgres("GET /api/agents/me/inbox-lite", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("agent-inbox-lite-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFixture() {
    const [companyAId, companyBId] = [randomUUID(), randomUUID()];
    const [agentA1Id, agentA2Id, agentB1Id] = [randomUUID(), randomUUID(), randomUUID()];
    const [activeRunId, activeIssueId] = [randomUUID(), randomUUID()];

    await db.insert(companies).values([
      { id: companyAId, name: "Inbox Co A", issuePrefix: "INA", requireBoardApprovalForNewAgents: false },
      { id: companyBId, name: "Inbox Co B", issuePrefix: "INB", requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(agents).values([
      { id: agentA1Id, companyId: companyAId, name: "Agent A1" },
      { id: agentA2Id, companyId: companyAId, name: "Agent A2" },
      { id: agentB1Id, companyId: companyBId, name: "Agent B1" },
    ]);
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId: companyAId,
      agentId: agentA1Id,
      status: "running",
    });

    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");
    const statuses = ["todo", "in_progress", "blocked"] as const;
    const priorities = ["critical", "high", "medium", "low"] as const;

    const eligibleRows = Array.from({ length: 54 }, (_, idx) => ({
      id: randomUUID(),
      companyId: companyAId,
      assigneeAgentId: agentA1Id,
      identifier: `INA-${idx + 2}`,
      title: `Active issue ${idx + 2}`,
      status: statuses[idx % statuses.length],
      priority: priorities[idx % priorities.length],
      updatedAt: new Date(baseMs + idx * 60_000),
    }));

    const excludedIds = {
      doneA1: randomUUID(),
      hiddenA1: randomUUID(),
      routineA1: randomUUID(),
      otherAgentA2: randomUUID(),
      otherCompanyB1: randomUUID(),
    };

    await db.insert(issues).values([
      {
        id: activeIssueId, companyId: companyAId, assigneeAgentId: agentA1Id, identifier: "INA-1",
        title: "Golden critical active run issue", status: "in_progress", priority: "critical",
        executionRunId: activeRunId, updatedAt: new Date(baseMs + 100 * 60_000),
      },
      ...eligibleRows,
      {
        id: excludedIds.doneA1, companyId: companyAId, assigneeAgentId: agentA1Id, identifier: "INA-901",
        title: "Done noise", status: "done", priority: "critical", updatedAt: new Date(baseMs + 200 * 60_000),
      },
      {
        id: excludedIds.hiddenA1, companyId: companyAId, assigneeAgentId: agentA1Id, identifier: "INA-902",
        title: "Hidden noise", status: "todo", priority: "critical",
        hiddenAt: new Date(baseMs + 201 * 60_000), updatedAt: new Date(baseMs + 201 * 60_000),
      },
      {
        id: excludedIds.routineA1, companyId: companyAId, assigneeAgentId: agentA1Id, identifier: "INA-903",
        title: "Routine noise", status: "todo", priority: "critical",
        originKind: "routine_execution", updatedAt: new Date(baseMs + 202 * 60_000),
      },
      {
        id: excludedIds.otherAgentA2, companyId: companyAId, assigneeAgentId: agentA2Id, identifier: "INA-904",
        title: "Agent A2 noise", status: "todo", priority: "critical", updatedAt: new Date(baseMs + 203 * 60_000),
      },
      {
        id: excludedIds.otherCompanyB1, companyId: companyBId, assigneeAgentId: agentB1Id, identifier: "INB-905",
        title: "Company B noise", status: "todo", priority: "critical", updatedAt: new Date(baseMs + 204 * 60_000),
      },
    ]);

    return { companyAId, agentA1Id, activeRunId, activeIssueId, excludedIds };
  }

  it.each([0, 101, Number.NaN, 12.5])(
    "listAgentInboxLite fails closed with HTTP 400 on direct invalid limit %s",
    async (badLimit) => {
      await expect(
        listAgentInboxLite(db, { companyId: randomUUID(), agentId: randomUUID(), limit: badLimit }),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it("caps default response at 50, preserves ordering, exclusions, 10-field shape, and golden activeRun", async () => {
    const { companyAId, agentA1Id, activeRunId, activeIssueId, excludedIds } = await seedFixture();
    const app = createApp(db, { type: "agent", companyId: companyAId, agentId: agentA1Id, source: "agent_key" });

    const defaultRes = await request(app).get("/api/agents/me/inbox-lite");
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.body).toHaveLength(50);

    const excludedSet = new Set(Object.values(excludedIds));
    const returnedIds = (defaultRes.body as Array<{ id: string }>).map((row) => row.id);
    expect(returnedIds.some((id) => excludedSet.has(id))).toBe(false);

    const priorityRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    const rows = defaultRes.body as Array<{ priority: string; updatedAt: string }>;
    const ranks = rows.map((row) => priorityRank[row.priority]);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(ranks.indexOf(0)).toBeLessThan(ranks.indexOf(1));
    for (let i = 1; i < rows.length; i++) {
      if (rows[i - 1].priority === rows[i].priority) {
        expect(Date.parse(rows[i - 1].updatedAt)).toBeGreaterThanOrEqual(Date.parse(rows[i].updatedAt));
      }
    }

    for (const item of defaultRes.body as Array<Record<string, unknown>>) {
      expect(Object.keys(item).sort()).toEqual(EXPECTED_KEYS);
    }

    const golden = defaultRes.body[0];
    expect(golden.id).toBe(activeIssueId);
    expect(Number.isNaN(Date.parse(golden.updatedAt))).toBe(false);
    expect(golden.activeRun).toMatchObject({ id: activeRunId, status: "running", agentId: agentA1Id });

    const limit3Res = await request(app).get("/api/agents/me/inbox-lite?limit=3");
    expect(limit3Res.status).toBe(200);
    expect(limit3Res.body).toHaveLength(3);
    expect(limit3Res.body.map((row: { id: string }) => row.id)).toEqual(returnedIds.slice(0, 3));

    const limit100Res = await request(app).get("/api/agents/me/inbox-lite?limit=100");
    expect(limit100Res.status).toBe(200);
    expect(limit100Res.body).toHaveLength(55);
    expect((limit100Res.body as Array<{ id: string }>).some((row) => excludedSet.has(row.id))).toBe(false);
  });

  it("enforces 401 agent auth before 400 query validation and rejects invalid ?limit= with 400", async () => {
    const { companyAId, agentA1Id } = await seedFixture();
    const unauthApp = createApp(db, { type: "none", source: "none" });
    const boardApp = createApp(db, {
      type: "board", userId: "user-1", companyIds: [companyAId], source: "session", isInstanceAdmin: false,
    });
    const agentApp = createApp(db, { type: "agent", companyId: companyAId, agentId: agentA1Id, source: "agent_key" });

    expect((await request(unauthApp).get("/api/agents/me/inbox-lite?limit=abc")).status).toBe(401);
    expect((await request(boardApp).get("/api/agents/me/inbox-lite?limit=abc")).status).toBe(401);

    for (const query of ["limit=0", "limit=101", "limit=abc", "limit=", "limit=5&limit=10"]) {
      expect((await request(agentApp).get(`/api/agents/me/inbox-lite?${query}`)).status).toBe(400);
    }
  });
});
