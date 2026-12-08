import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { errorHandler } from "../middleware/error-handler.js";

const mocks = vi.hoisted(() => ({
  getMembership: vi.fn(),
  canUser: vi.fn(),
  logActivity: vi.fn(async () => {}),
  createThread: vi.fn(),
  createIssue: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => ({ getMembership: mocks.getMembership, canUser: mocks.canUser }),
  logActivity: mocks.logActivity,
  issueService: () => ({ create: mocks.createIssue }),
}));
vi.mock("../services/collab-channels.js", () => ({
  collabChannelsService: () => ({ createThread: mocks.createThread }),
}));

import { botProactiveRoutes } from "../routes/bot-proactive.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER_CO = "99999999-9999-4999-8999-999999999999";
const IDEA_ID = "22222222-2222-4222-8222-222222222222";
const CH_ID = "33333333-3333-4333-8333-333333333333";
const BOT_ID = "44444444-4444-4444-8444-444444444444";
const AGENT_ID = "55555555-5555-4555-8555-555555555555";

function makeFakeDb(cfg: {
  selectQueue?: unknown[][];
  updateQueue?: unknown[][];
}) {
  const selects = [...(cfg.selectQueue ?? [])];
  const updates = [...(cfg.updateQueue ?? [])];
  const stats = { leftJoinCalls: 0, txCalls: 0, forUpdateCalls: 0 };
  const nextSelect = () => selects.shift() ?? [];
  const nextUpdate = () => updates.shift() ?? [];
  const makeLimitResult = () => {
    const rows = nextSelect();
    const p = Promise.resolve(rows) as Promise<unknown[]> & { for?: () => Promise<unknown[]> };
    p.for = () => { stats.forUpdateCalls += 1; return Promise.resolve(rows); };
    return p;
  };
  const whereResult = () => ({
    orderBy: () => ({ limit: () => makeLimitResult() }),
    limit: () => makeLimitResult(),
  });
  const selectChain = () => ({
    from: () => ({
      leftJoin: () => { stats.leftJoinCalls += 1; return { where: whereResult }; },
      where: whereResult,
    }),
  });
  const fake = {
    stats,
    select: () => selectChain(),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => nextUpdate(),
        }),
      }),
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
      stats.txCalls += 1;
      return fn(fake);
    },
  };
  return fake;
}

function makeApp(db: unknown, actor: Record<string, unknown> = {
  type: "board", source: "session", userId: "u-admin", isInstanceAdmin: true, companyIds: [CO],
}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = actor;
    next();
  });
  app.use("/api", botProactiveRoutes(db as never));
  app.use(errorHandler);
  return app;
}

describe("BOT-2e proactive Feed/Goals/Ideas projections & channel/bot restore API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getMembership.mockResolvedValue({ membershipRole: "owner" });
    mocks.canUser.mockResolvedValue(true);
  });

  it("redacts sensitive fields in Feed and serves Goals and Ideas projections", async () => {
    const now = new Date("2026-12-08T00:00:00.000Z");
    const db = makeFakeDb({
      selectQueue: [
        [{ activityLog: { id: randomUUID(), companyId: CO, action: "bot.ping", entityType: "bot", entityId: BOT_ID, actorType: "user", actorId: "u1", agentId: null, details: { token: "pcp_bot_secret123", note: "ok" }, createdAt: now } }],
        [{ id: randomUUID(), companyId: CO, title: "Q4 Goal", description: "Ship native bots", level: "company", status: "active", parentId: null, ownerAgentId: AGENT_ID, createdAt: now, updatedAt: now }],
        [{ id: IDEA_ID, companyId: CO, kind: "success_recipe", title: "Automate triage", summary: "Auto-route alerts", status: "draft", whatWorked: "Use endpoint bridge", scopeTags: ["ops"], supersededById: null, createdAt: now }],
      ],
    });
    const app = makeApp(db);

    const feed = await request(app).get(`/api/companies/${CO}/bot-workspace/feed?limit=10`);
    expect(feed.status).toBe(200);
    expect(db.stats.leftJoinCalls).toBe(1);
    expect(feed.body).toHaveLength(1);
    expect(JSON.stringify(feed.body[0].details)).not.toContain("pcp_bot_secret123");
    expect((await request(app).get(`/api/companies/${CO}/bot-workspace/feed?limit=0`)).status).toBe(400);

    const goals = await request(app).get(`/api/companies/${CO}/bot-workspace/goals`);
    expect(goals.status).toBe(200);
    expect(goals.body[0].title).toBe("Q4 Goal");

    const ideas = await request(app).get(`/api/companies/${CO}/bot-workspace/ideas`);
    expect(ideas.status).toBe(200);
    expect(ideas.body[0].id).toBe(IDEA_ID);
  });

  it("executes an idea as an issue or collab_thread and rejects retired ideas with 409", async () => {
    const now = new Date("2026-12-08T00:00:00.000Z");
    const draftIdea = { id: IDEA_ID, companyId: CO, title: "Triage idea", summary: "Summary", whatWorked: "Playbook", status: "draft", supersededById: null };
    mocks.createIssue.mockResolvedValue({ id: "iss-1", title: "Triage idea" });
    mocks.createThread.mockResolvedValue({ id: "thr-1", channelId: CH_ID, title: "Triage idea" });

    const issueDb = makeFakeDb({ selectQueue: [[draftIdea]] });
    const issueApp = makeApp(issueDb);
    const issueRes = await request(issueApp)
      .post(`/api/companies/${CO}/bot-workspace/ideas/${IDEA_ID}/execute`)
      .send({ priority: "high" });
    expect(issueRes.status).toBe(201);
    expect(issueDb.stats.txCalls).toBe(1);
    expect(issueDb.stats.forUpdateCalls).toBe(1);
    expect(issueRes.body).toMatchObject({ targetType: "issue", sourceIdeaId: IDEA_ID, issue: { id: "iss-1" } });
    expect(mocks.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "bot_workspace.idea_executed" }));

    const threadApp = makeApp(makeFakeDb({ selectQueue: [[draftIdea], [{ id: AGENT_ID }]] }));
    const threadRes = await request(threadApp)
      .post(`/api/companies/${CO}/bot-workspace/ideas/${IDEA_ID}/execute`)
      .send({ channelId: CH_ID, targetAgentId: AGENT_ID });
    expect(threadRes.status).toBe(201);
    expect(threadRes.body).toMatchObject({ targetType: "collab_thread", sourceIdeaId: IDEA_ID, thread: { id: "thr-1" } });

    const retiredApp = makeApp(makeFakeDb({ selectQueue: [[{ ...draftIdea, status: "retired", createdAt: now }]] }));
    const retiredRes = await request(retiredApp)
      .post(`/api/companies/${CO}/bot-workspace/ideas/${IDEA_ID}/execute`)
      .send({});
    expect(retiredRes.status).toBe(409);
  });

  it("archives and restores collab channels for admins and denies non-admin actors before UUID validation", async () => {
    const now = new Date("2026-12-08T00:00:00.000Z");
    const archivedRow = { id: CH_ID, companyId: CO, slug: "ops", name: "Ops", description: null, memberAgentIds: [], leadAgentId: null, archivedAt: now, createdByUserId: "u1", createdAt: now, updatedAt: now };
    const restoredRow = { ...archivedRow, archivedAt: null };
    const app = makeApp(makeFakeDb({ updateQueue: [[archivedRow], [restoredRow]] }));

    const arch = await request(app).post(`/api/companies/${CO}/collab-channels/${CH_ID}/archive`);
    expect(arch.status).toBe(200);
    expect(arch.body.archivedAt).toBe(now.toISOString());

    const rest = await request(app).post(`/api/companies/${CO}/collab-channels/${CH_ID}/restore`);
    expect(rest.status).toBe(200);
    expect(rest.body.archivedAt).toBeNull();

    // Non-admin member with malformed channelId must get 403 BEFORE 400 UUID validation
    mocks.getMembership.mockResolvedValue({ membershipRole: "member" });
    mocks.canUser.mockResolvedValue(false);
    const memberApp = makeApp(makeFakeDb({}), { type: "board", source: "session", userId: "u-member", isInstanceAdmin: false, companyIds: [CO] });
    const denied = await request(memberApp).post(`/api/companies/${CO}/collab-channels/not-a-uuid/restore`);
    expect(denied.status).toBe(403);

    // Cross-company actor gets 403
    const cross = await request(memberApp).get(`/api/companies/${OTHER_CO}/bot-workspace/feed`);
    expect(cross.status).toBe(403);
  });

  it("restores paused bots without exposing token hashes and strictly blocks revoked bots with 409", async () => {
    const now = new Date("2026-12-08T00:00:00.000Z");
    const restoredBot = { id: BOT_ID, companyId: CO, kind: "company", name: "OpsBot", ownerUserId: null, teamId: null, agentId: null, callableBy: "company", status: "active", webhookUrl: null, lastPingAt: null, lastPingStatus: null, createdAt: now, updatedAt: now };

    const okApp = makeApp(makeFakeDb({ updateQueue: [[restoredBot], [restoredBot]] }));
    const okRes = await request(okApp).post(`/api/companies/${CO}/enterprise-bots/bots/${BOT_ID}/restore`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe("active");
    expect("inboundTokenHash" in okRes.body).toBe(false);
    expect("tokenSecretId" in okRes.body).toBe(false);
    const aliasRes = await request(okApp).post(`/api/companies/${CO}/bots/${BOT_ID}/restore`);
    expect(aliasRes.status).toBe(200);

    // Revoked bot MUST NEVER be restored -> 409 revoked_bot_cannot_be_restored
    const revokedApp = makeApp(makeFakeDb({ updateQueue: [[]], selectQueue: [[{ status: "revoked" }]] }));
    const revokedRes = await request(revokedApp).post(`/api/companies/${CO}/enterprise-bots/bots/${BOT_ID}/restore`);
    expect(revokedRes.status).toBe(409);
    expect(revokedRes.body.error).toContain("revoked_bot_cannot_be_restored");

    // Malformed botId for authorized admin returns 400
    const badId = await request(okApp).post(`/api/companies/${CO}/enterprise-bots/bots/bad-id/restore`);
    expect(badId.status).toBe(400);
  });
});
