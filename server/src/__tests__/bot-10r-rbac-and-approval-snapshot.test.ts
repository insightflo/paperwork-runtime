import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { createEnterpriseBotsRouter } from "../routes/enterprise-bots.js";
import { evaluateTerminalCommand } from "../services/bot-governance.js";
import {
  BOT_CHANNEL_OWNER_APPROVAL_TYPE,
  createBotTerminalChannelService,
  type BotActor,
  type BotPendingApprovalRecord,
  type BotTerminalRecord,
  type EnterpriseBotRecord,
  type EnterpriseBotStore,
} from "../services/bot-terminal-channel.js";

const COMPANY = "00000000-0000-4000-8000-000000000001";
const OTHER_COMPANY = "00000000-0000-4000-8000-000000000002";
const TEAM_A = "10000000-0000-4000-8000-000000000001";
const TEAM_B = "10000000-0000-4000-8000-000000000002";
const BOT_ID = "20000000-0000-4000-8000-000000000001";
const TERMINAL_ID = "30000000-0000-4000-8000-000000000001";
const CHANNEL_ID = "40000000-0000-4000-8000-000000000001";
const APPROVAL_ID = "50000000-0000-4000-8000-000000000001";
const OWNER = "u-owner";
const ADMIN = "u-admin";
const MEMBER = "u-member";
const VIEWER = "u-viewer";
const CROSS = "u-cross";
const NOW = new Date("2026-12-10T00:00:00.000Z");

function createHarness() {
  const terminal: BotTerminalRecord = {
    id: TERMINAL_ID, companyId: COMPANY, kind: "worker_node", name: "gpu-node",
    ownerUserId: null, teamId: TEAM_B, botId: null, tokenHash: "0".repeat(64),
    transport: "outbound_wss", status: "offline", lastSeenAt: null, revokedAt: null,
    telemetry: null, healthHistory: null,
  };
  const bot: EnterpriseBotRecord = {
    id: BOT_ID, companyId: COMPANY, kind: "personal", name: "Maya Bot",
    ownerUserId: OWNER, teamId: null, agentId: null, callableBy: "company", status: "active",
    webhookUrl: null, tokenSecretId: null, inboundTokenHash: null, lastPingAt: null, lastPingStatus: null,
  };
  const approval: BotPendingApprovalRecord = {
    id: APPROVAL_ID, companyId: COMPANY, type: BOT_CHANNEL_OWNER_APPROVAL_TYPE, status: "pending",
    payload: {
      channelId: CHANNEL_ID,
      botId: BOT_ID,
      botName: "Maya Bot",
      fromUserName: "Dev",
      toTerminalId: TERMINAL_ID,
      toTerminalName: "owner-laptop",
      toOwnerName: "Maya",
      action: "run inbox.triage on owner terminal",
    },
    requestedByUserId: MEMBER, requestedByAgentId: null, decidedByUserId: null,
    decisionNote: null, decidedAt: null, createdAt: NOW,
  };
  const terminals = new Map([[terminal.id, terminal]]);
  const bots = new Map([[bot.id, bot]]);
  const approvals = new Map([[approval.id, approval]]);
  const notUsed = (): Promise<never> => Promise.reject(new Error("not_used"));
  const store: EnterpriseBotStore = {
    createTerminal: notUsed,
    getTerminal: async (companyId, id) => {
      const row = terminals.get(id);
      return row && row.companyId === companyId ? { ...row } : null;
    },
    getTerminalById: async (id) => terminals.get(id) ?? null,
    markTerminalSeen: notUsed,
    revokeTerminal: notUsed,
    getBot: async (companyId, id) => {
      const row = bots.get(id);
      return row && row.companyId === companyId ? { ...row } : null;
    },
    getBotById: async (id) => bots.get(id) ?? null,
    listBots: async (companyId) => [...bots.values()].filter((row) => row.companyId === companyId).map((row) => ({ ...row })),
    listBotCapabilities: async () => [],
    listTerminals: async (companyId) => [...terminals.values()].filter((row) => row.companyId === companyId).map((row) => ({ ...row })),
    listChannels: async (companyId) => companyId === COMPANY
      ? [{ id: CHANNEL_ID, companyId: COMPANY, kind: "shared", name: "shared-ops", teamId: null }]
      : [],
    listTeams: async () => [{ id: TEAM_A, name: "A" }, { id: TEAM_B, name: "B" }],
    listPendingApprovals: async (companyId) => [...approvals.values()]
      .filter((row) => row.companyId === companyId && row.status === "pending")
      .map((row) => ({ ...row, payload: { ...row.payload } })),
    createBot: notUsed,
    updateBot: notUsed,
    deleteBot: notUsed,
    recordBotPing: notUsed,
    decideApproval: async (companyId, approvalId, decidedByUserId, status, note, decidedAt) => {
      const row = approvals.get(approvalId);
      if (!row || row.companyId !== companyId) return null;
      Object.assign(row, { status, decidedByUserId, decisionNote: note, decidedAt });
      return { ...row };
    },
    getBotCapability: notUsed,
    getChannel: notUsed,
    listChannelMemberIds: notUsed,
    hasChannelOwnerApproval: notUsed,
  };

  const directory: Record<string, { role: BotActor["role"]; teamId: string | null; companyId?: string }> = {
    [OWNER]: { role: "member", teamId: TEAM_B },
    [ADMIN]: { role: "admin", teamId: TEAM_A },
    [MEMBER]: { role: "member", teamId: TEAM_B },
    [VIEWER]: { role: "viewer", teamId: TEAM_B },
    [CROSS]: { role: "member", teamId: TEAM_A, companyId: OTHER_COMPANY },
  };
  const resolveActor = (req: Request, companyId: string): BotActor | null => {
    const userId = String(req.headers["x-actor"] ?? "");
    const row = directory[userId];
    return row ? { userId, companyId: row.companyId ?? companyId, teamId: row.teamId, role: row.role } : null;
  };
  const service = createBotTerminalChannelService(store, { now: () => NOW });
  const app = express();
  app.use(express.json());
  app.use("/api/enterprise-bots", createEnterpriseBotsRouter(service, resolveActor));
  app.use(errorHandler);
  return { app, approvals };
}

describe("R07 worker-node RBAC regression", () => {
  const execAs = (app: express.Express, userId: string, companyId = COMPANY) =>
    request(app).post(`/api/enterprise-bots/terminals/${TERMINAL_ID}/commands`)
      .set("x-actor", userId)
      .send({ companyId, action: "exec" });

  it("denies a non-team company admin issuing exec on a worker_node", async () => {
    const { app } = createHarness();
    const res = await execAs(app, ADMIN).expect(403);
    expect(res.body.error).toBe("worker_node_access_denied");
  });

  it("denies a viewer issuing exec on a worker_node", async () => {
    const { app } = createHarness();
    const res = await execAs(app, VIEWER).expect(403);
    expect(res.body.error).toBe("worker_node_viewer_denied");
  });

  it("denies a cross-company actor issuing exec on a worker_node", async () => {
    const { app } = createHarness();
    const res = await execAs(app, CROSS).expect(403);
    expect(res.body.error).toBe("company_scope_denied");
  });

  it("allows a same-team member in the direct governance check", () => {
    expect(evaluateTerminalCommand({
      callerUserId: MEMBER, callerTeamId: TEAM_B, callerRole: "member", callerCompanyId: COMPANY,
      companyId: COMPANY, kind: "worker_node", ownerUserId: null, teamId: TEAM_B,
      status: "active", action: "exec",
    })).toEqual({ allowed: true, reason: "allowed" });
  });
});

describe("R08 approval snapshot projection and decisionNote", () => {
  it("projects live snapshot approvals with toOwnerUserId alongside toOwnerName", async () => {
    const { app } = createHarness();
    const snap = await request(app)
      .get(`/api/enterprise-bots/companies/${COMPANY}/snapshot`)
      .set("x-actor", MEMBER)
      .expect(200);
    expect(snap.body.pendingApprovals).toHaveLength(1);
    expect(snap.body.pendingApprovals[0]).toMatchObject({
      id: APPROVAL_ID,
      channelId: CHANNEL_ID,
      botId: BOT_ID,
      botName: "Maya Bot",
      toTerminalId: TERMINAL_ID,
      toOwnerName: "Maya",
      toOwnerUserId: OWNER,
    });
    expect(typeof snap.body.pendingApprovals[0].toOwnerUserId).toBe("string");
  });

  it("prefers explicit payload.toOwnerUserId over the bot owner lookup", async () => {
    const { app, approvals } = createHarness();
    const approval = approvals.get(APPROVAL_ID);
    expect(approval).toBeDefined();
    approval!.payload.toOwnerUserId = "u-explicit-owner";
    const snap = await request(app)
      .get(`/api/enterprise-bots/companies/${COMPANY}/snapshot`)
      .set("x-actor", MEMBER)
      .expect(200);
    expect(snap.body.pendingApprovals[0]).toMatchObject({
      id: APPROVAL_ID,
      toOwnerUserId: "u-explicit-owner",
    });
  });

  it("persists decisionNote through the approval decision endpoint", async () => {
    const { app, approvals } = createHarness();
    const decided = await request(app)
      .post(`/api/enterprise-bots/companies/${COMPANY}/approvals/${APPROVAL_ID}/decision`)
      .set("x-actor", ADMIN)
      .send({ decision: "approve", note: "verified by owner" })
      .expect(200);
    expect(decided.body.approval).toMatchObject({
      id: APPROVAL_ID,
      status: "approved",
      decidedByUserId: ADMIN,
      decisionNote: "verified by owner",
    });
    expect(approvals.get(APPROVAL_ID)).toMatchObject({
      status: "approved",
      decidedByUserId: ADMIN,
      decisionNote: "verified by owner",
    });
  });
});
