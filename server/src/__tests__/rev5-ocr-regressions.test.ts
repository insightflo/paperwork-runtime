import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const mocks = vi.hoisted(() => ({
  createBot: vi.fn(),
  loadBotConfigs: vi.fn(async () => []),
  registerCommands: vi.fn(),
  subscribeLive: vi.fn(() => () => {}),
  publishLiveEvent: vi.fn(),
  cancelEndpointTask: vi.fn(() => false),
}));

vi.mock("../channel/telegram/bot.js", () => ({
  createTelegramBot: mocks.createBot,
  loadTelegramBotConfigs: mocks.loadBotConfigs,
}));
vi.mock("../channel/telegram/commands.js", () => ({
  registerTelegramCommands: mocks.registerCommands,
}));
vi.mock("../services/live-events.js", () => ({
  subscribeCompanyLiveEvents: mocks.subscribeLive,
  publishLiveEvent: mocks.publishLiveEvent,
}));
vi.mock("../realtime/bot-terminal-ws.js", () => ({
  globalBotTerminalWsRegistry: {
    notifyEndpointTaskAvailable: vi.fn(),
    revokeEndpointSocket: vi.fn(),
    cancelEndpointTask: mocks.cancelEndpointTask,
  },
}));

import { createChannelRegistry, getChannelRegistry } from "../channel/index.js";
import { clearChatId, getChatId, registerChatId, registerOutboundNotifierForCompany } from "../channel/telegram/outbound.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createEndpointBotPairingService, createMemoryEndpointBotPairingStore } from "../services/endpoint-bot-pairing.js";
import { executeMcpCollabTool, McpToolError } from "../services/mcp-collab-tools.js";

const CO = "11111111-1111-4111-8111-111111111111";
const CH = "22222222-2222-4222-8222-222222222222";
const TH = "33333333-3333-4333-8333-333333333333";

function makeConfigDb(rows: Array<Record<string, unknown>>) {
  return {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => rows }) }) }),
  };
}

describe("REV-5 OCR review regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearChatId(CO);
  });

  it("clears stale chatId on teardown, overwrites on sync, and skips hydration on stale epoch", async () => {
    const db = makeConfigDb([]) as never;
    const registry = createChannelRegistry(db);
    registerChatId(CO, 1001);
    expect(getChatId(CO)).toBe(1001);

    await registry.disconnectTelegramCompany(CO);
    expect(getChatId(CO)).toBeUndefined();

    // Stale startup epoch must NOT hydrate an orphan chatId
    const staleEpoch = registry.getMutationEpoch() - 1;
    expect(registerOutboundNotifierForCompany(db, CO, 2002, staleEpoch, false)).toBe(false);
    expect(getChatId(CO)).toBeUndefined();

    // Active sync overwrites stale chatId and clears when removed
    registerChatId(CO, 3003);
    expect(registerOutboundNotifierForCompany(db, CO, 4004)).toBe(true);
    expect(getChatId(CO)).toBe(4004);
    expect(registerOutboundNotifierForCompany(db, CO, null)).toBe(true);
    expect(getChatId(CO)).toBeUndefined();
    expect(getChannelRegistry()).toBe(registry);
  });

  it("refuses syncTelegramCompany when botUsername is missing/blank and tears down stale chatId", async () => {
    const row = { enabled: true, configJson: { botTokenSecretId: "sec-1", botUsername: "   ", telegramChatId: 5005 } };
    const registry = new (getChannelRegistry().constructor as new (db: never) => ReturnType<typeof getChannelRegistry>)(
      makeConfigDb([row]) as never,
    );
    registerChatId(CO, 5005);

    await expect(registry.syncTelegramCompany(CO)).resolves.toBe("disconnected");
    expect(mocks.createBot).not.toHaveBeenCalled();
    expect(getChatId(CO)).toBeUndefined();
  });

  it("emits notified flag on task_cancelled and enforces auth before taskId validation on ack", async () => {
    const store = createMemoryEndpointBotPairingStore();
    const service = createEndpointBotPairingService(store);
    const issued = await service.issuePairingCode({ companyId: CO, botName: "dev-mac", requestedFolders: [{ path: "/tmp/work", mode: "rw" }] });
    const paired = await service.completePairing({ code: issued.code, os: "darwin", arch: "arm64", detectedClis: ["codex"] });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = req.header("x-board") === "1"
        ? { type: "board", source: "session", userId: "u1", isInstanceAdmin: true, companyIds: [CO] }
        : { type: "none", source: "none" };
      next();
    });
    app.use("/api", endpointBotRoutes(store));
    app.use(errorHandler);

    const taskId = randomUUID();
    mocks.cancelEndpointTask.mockReturnValueOnce(false);
    const cancelRes = await request(app)
      .post(`/api/companies/${CO}/endpoints/${paired.deviceId}/tasks/${taskId}/cancel`)
      .set("x-board", "1");
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body).toMatchObject({ cancelled: true, notified: false });
    expect(mocks.publishLiveEvent).toHaveBeenCalledWith({
      companyId: CO,
      type: "endpoint.task.updated",
      payload: { deviceId: paired.deviceId, action: "task_cancelled", taskId, notified: false },
    });

    // Unauthenticated ack with malformed taskId must still return 401 before 400 validation
    const unauthAck = await request(app).post(`/api/endpoints/${paired.deviceId}/tasks/%20%20/ack`).send({ ok: true });
    expect(unauthAck.status).toBe(401);

    // Authenticated ack with whitespace-only taskId returns 400
    const badTaskAck = await request(app)
      .post(`/api/endpoints/${paired.deviceId}/tasks/%20%20/ack`)
      .set("Authorization", `Bearer ${paired.deviceToken}`)
      .set("x-company-id", CO)
      .send({ ok: true });
    expect(badTaskAck.status).toBe(400);
  });

  it("drops whitespace-only notify_human values, assigns order-independent fallback IDs, and keeps strict rejection", async () => {
    const postMessage = vi.fn(async (_c: string, _ch: string, _th: string, input: Record<string, unknown>) => ({
      id: randomUUID(), channelId: CH, threadId: TH, authorType: "user", authorId: "u1",
      actionKind: "message", targetAgentId: null, body: input.body, expectsReply: false, createdAt: new Date(),
    }));
    const deps = { collabService: () => ({ postMessage }) as never, logActivity: vi.fn(async () => {}) };
    const actor = { companyId: CO, actorType: "user" as const, actorId: "u1", agentId: null };

    const res = await executeMcpCollabTool({} as never, actor, "notify_human", {
      channelId: CH,
      threadId: TH,
      body: "Pick an option",
      choices: [
        "Approve",
        { id: "choice-1", label: "Reject", value: "reject" },
        { id: "empty-val", label: "Ghost", value: "   " },
        { id: "   ", label: "Defer", value: "defer" },
      ],
    }, deps) as { choices: Array<{ id: string; label: string; value: string }> };

    expect(res.choices).toEqual([
      { id: "choice-2", label: "Approve", value: "Approve" },
      { id: "choice-1", label: "Reject", value: "reject" },
      { id: "choice-3", label: "Defer", value: "defer" },
    ]);
    expect(postMessage).toHaveBeenCalledWith(CO, CH, TH, expect.objectContaining({ choices: res.choices }));

    await expect(executeMcpCollabTool({} as never, actor, "notify_human", {
      channelId: CH, threadId: TH, body: "Strict check",
      choices: [{ id: "ok", label: "Yes", value: "yes", unknownField: true }],
    }, deps)).rejects.toMatchObject({ rpcCode: -32602 } satisfies Partial<McpToolError>);
  });
});
