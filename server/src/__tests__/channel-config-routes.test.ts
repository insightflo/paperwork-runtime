import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { channelConfigRoutes, validateTelegramBotConnection } from "../routes/channel-config.js";

const COMPANY = "company-1";
const mocks = vi.hoisted(() => ({
  logActivity: vi.fn(),
  resolveSecret: vi.fn(),
  getMembership: vi.fn(),
  canUser: vi.fn(),
  disconnect: vi.fn(),
  sync: vi.fn(),
  getOptional: vi.fn(),
  getChannel: vi.fn(),
  createBot: vi.fn(),
  loadBotConfigs: vi.fn(),
  registerCommands: vi.fn(),
  registerOutbound: vi.fn(),
  initOutbound: vi.fn(),
  subscribeLive: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  logActivity: mocks.logActivity,
  secretService: () => ({ resolveSecretValue: mocks.resolveSecret }),
}));
vi.mock("../services/access.js", () => ({
  accessService: () => ({ getMembership: mocks.getMembership, canUser: mocks.canUser }),
}));
vi.mock("../channel/index.js", () => ({
  getChannelRegistry: mocks.getChannel,
  getOptionalChannelRegistry: mocks.getOptional,
}));
vi.mock("../channel/telegram/bot.js", () => ({
  createTelegramBot: mocks.createBot,
  loadTelegramBotConfigs: mocks.loadBotConfigs,
}));
vi.mock("../channel/telegram/commands.js", () => ({
  registerTelegramCommands: mocks.registerCommands,
}));
vi.mock("../channel/telegram/outbound.js", () => ({
  initOutboundNotifier: mocks.initOutbound,
  registerOutboundNotifierForCompany: mocks.registerOutbound,
}));
vi.mock("../services/live-events.js", () => ({
  subscribeCompanyLiveEvents: mocks.subscribeLive,
}));

function makeApp(db: unknown) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { actor: unknown }).actor = {
      type: "board", source: "session", userId: "user-1", isInstanceAdmin: false, companyIds: [COMPANY],
    };
    next();
  });
  app.use("/api", channelConfigRoutes(db as never));
  app.use(errorHandler);
  return app;
}

function makeDb(opts: { existing?: Record<string, unknown>; deleted?: boolean } = {}) {
  const events: string[] = [];
  const row = {
    id: "cfg-1", companyId: COMPANY, kind: "telegram", enabled: false,
    configJson: { botUsername: "test_bot", botTokenSecretId: "sec-1", telegramChatId: 777 },
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  const returningDelete = vi.fn(async () => {
    events.push("delete");
    return opts.deleted === false ? [] : [{ id: row.id }];
  });
  const tx = { delete: vi.fn(() => ({ where: vi.fn(() => ({ returning: returningDelete })) })) };
  const returningInsert = vi.fn(async () => {
    events.push("db-save");
    return [row];
  });
  const values = vi.fn(() => ({
    onConflictDoUpdate: vi.fn(() => ({ returning: returningInsert })),
  }));
  const db = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => (opts.existing ? [opts.existing] : [])) })),
      })),
    })),
    insert: vi.fn(() => ({ values })),
    transaction: vi.fn(async (cb: (txArg: typeof tx) => Promise<unknown>) => {
      events.push("tx:start");
      const result = await cb(tx);
      events.push("tx:commit");
      return result;
    }),
  };
  return { db, tx, values, events, row, returningDelete, returningInsert };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getMembership.mockResolvedValue({ status: "active", membershipRole: "admin" });
  mocks.canUser.mockResolvedValue(false);
  mocks.logActivity.mockResolvedValue(undefined);
  mocks.disconnect.mockResolvedValue(true);
  mocks.sync.mockResolvedValue("connected");
  mocks.getOptional.mockReturnValue({ disconnectTelegramCompany: mocks.disconnect, syncTelegramCompany: mocks.sync });
  mocks.createBot.mockReset();
  mocks.loadBotConfigs.mockReset().mockResolvedValue([]);
  mocks.registerCommands.mockReset();
  mocks.registerOutbound.mockReset();
  mocks.initOutbound.mockReset().mockResolvedValue(undefined);
  mocks.subscribeLive.mockReset().mockImplementation(() => vi.fn());
  mocks.getChannel.mockReset();
});

afterEach(() => vi.unstubAllGlobals());

describe("Telegram channel connection validation", () => {
  it("validates a bot token with Telegram getMe", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ ok: true, result: { username: "inflo_research_bot", first_name: "Inflo Research" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateTelegramBotConnection({ botToken: "8991408179:token", botUsername: "inflo_research_bot" });
    expect(result).toEqual({ ok: true, botUsername: "inflo_research_bot" });
    expect(fetchMock).toHaveBeenCalledWith("https://api.telegram.org/bot8991408179:token/getMe", { method: "POST" });
  });

  it("reports when the saved username does not match the token owner", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: true, result: { username: "other_bot" } }) }));
    const result = await validateTelegramBotConnection({ botToken: "8991408179:token", botUsername: "inflo_research_bot" });
    expect(result).toEqual({ ok: false, botUsername: "other_bot", error: "Bot username mismatch: token belongs to @other_bot" });
  });

  it("surfaces Telegram API errors without exposing the token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ json: async () => ({ ok: false, description: "Unauthorized" }) }));
    const result = await validateTelegramBotConnection({ botToken: "8991408179:bad-token", botUsername: "inflo_research_bot" });
    expect(result).toEqual({ ok: false, error: "Unauthorized" });
  });
});

describe("channel config routes", () => {
  it("deletes Telegram config in one transaction and disconnects live state post-commit", async () => {
    const f = makeDb();
    mocks.disconnect.mockImplementation(async () => { f.events.push("disconnect"); return true; });
    const res = await request(makeApp(f.db)).delete(`/api/companies/${COMPANY}/channel/config`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, liveDisconnected: true });
    expect(f.db.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.logActivity).toHaveBeenCalledTimes(1);
    expect(mocks.logActivity.mock.calls[0]?.[0]).toBe(f.tx);
    expect(mocks.logActivity.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      action: "channel.config.deleted", entityType: "channel_config", entityId: "cfg-1", details: { kind: "telegram" },
    }));
    expect(JSON.stringify(mocks.logActivity.mock.calls[0]?.[1])).not.toMatch(/configJson|botTokenSecretId/);
    expect(f.events).toEqual(["tx:start", "delete", "tx:commit", "disconnect"]);
    expect(mocks.disconnect).toHaveBeenCalledWith(COMPANY);
  });

  it("returns 404 without activity or live disconnect when Telegram is not configured", async () => {
    const f = makeDb({ deleted: false });
    const res = await request(makeApp(f.db)).delete(`/api/companies/${COMPANY}/channel/config`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Telegram channel not configured" });
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it("rejects non-admin actors before touching the database", async () => {
    mocks.getMembership.mockResolvedValue({ status: "active", membershipRole: "viewer" });
    const f = makeDb();
    const res = await request(makeApp(f.db)).delete(`/api/companies/${COMPANY}/channel/config`);

    expect(res.status).toBe(403);
    expect(f.db.transaction).not.toHaveBeenCalled();
    expect(f.tx.delete).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it("keeps a post-commit live disconnect failure out of the transactional response", async () => {
    const f = makeDb();
    mocks.disconnect.mockRejectedValue(new Error("stop exploded"));
    const res = await request(makeApp(f.db)).delete(`/api/companies/${COMPANY}/channel/config`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: true, liveDisconnected: false });
  });

  it("preserves telegramChatId and syncs live state when PUT disables the channel", async () => {
    const f = makeDb({ existing: { configJson: { botUsername: "old_bot", botTokenSecretId: "sec-1", telegramChatId: 777 } } });
    const res = await request(makeApp(f.db)).put(`/api/companies/${COMPANY}/channel/config`)
      .send({ botUsername: "test_bot", botTokenSecretId: "sec-1", enabled: false });

    expect(res.status).toBe(200);
    expect(res.body.telegramChatId).toBe(777);
    expect(f.values).toHaveBeenCalledWith(expect.objectContaining({
      enabled: false,
      configJson: expect.objectContaining({ telegramChatId: 777 }),
    }));
    expect(mocks.sync).toHaveBeenCalledWith(COMPANY);
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it("syncs live state even when PUT activity logging fails", async () => {
    const f = makeDb();
    mocks.logActivity.mockRejectedValue(new Error("activity failed"));
    const res = await request(makeApp(f.db)).put(`/api/companies/${COMPANY}/channel/config`)
      .send({ botUsername: "test_bot", botTokenSecretId: "sec-1", enabled: false });

    expect(res.status).toBe(500);
    expect(mocks.sync).toHaveBeenCalledWith(COMPANY);
  });

  it("invokes syncTelegramCompany after the DB save when PUT enables the channel", async () => {
    const f = makeDb();
    mocks.sync.mockImplementation(async () => { f.events.push("sync"); return "connected"; });
    const res = await request(makeApp(f.db)).put(`/api/companies/${COMPANY}/channel/config`)
      .send({ botUsername: "test_bot", botTokenSecretId: "sec-1", enabled: true });

    expect(res.status).toBe(200);
    expect(mocks.sync).toHaveBeenCalledWith(COMPANY);
    expect(f.events).toEqual(["db-save", "sync"]);
  });

  it("falls back to disconnectTelegramCompany for a partial registry when PUT disables the channel", async () => {
    mocks.getOptional.mockReturnValue({ disconnectTelegramCompany: mocks.disconnect });
    const f = makeDb();
    const res = await request(makeApp(f.db)).put(`/api/companies/${COMPANY}/channel/config`)
      .send({ botUsername: "test_bot", botTokenSecretId: "sec-1", enabled: false });

    expect(res.status).toBe(200);
    expect(mocks.disconnect).toHaveBeenCalledWith(COMPANY);
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("keeps a successful PUT response when live sync fails", async () => {
    const f = makeDb();
    mocks.sync.mockRejectedValue(new Error("telegram network down"));
    const res = await request(makeApp(f.db)).put(`/api/companies/${COMPANY}/channel/config`)
      .send({ botUsername: "test_bot", botTokenSecretId: "sec-1", enabled: true });

    expect(res.status).toBe(200);
    expect(mocks.sync).toHaveBeenCalledWith(COMPANY);
  });
});

type RegistryInternals = {
  bots: Map<string, { stop: () => Promise<void>; sendMessage: (chatId: number, text: string) => Promise<void> }>;
  liveEventHandlers: Map<string, (event: { type: string; payload?: Record<string, unknown> }) => void>;
  handleLiveEvent: (event: { companyId: string; type: string; payload?: Record<string, unknown> }) => void;
  subscribeToLiveEvents: () => void;
};

async function makeRealRegistry(db: unknown = {}) {
  const actual = await vi.importActual<typeof import("../channel/index.js")>("../channel/index.js");
  const registry = new actual.ChannelRegistry(db as never);
  return { registry, inner: registry as unknown as RegistryInternals };
}

function makeConfigDb(rows: Array<Record<string, unknown>>, onLimit?: () => Promise<void>) {
  const limit = vi.fn(async () => {
    await onLimit?.();
    return rows.slice(0, 1);
  });
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { db: { select }, select, from, where, limit };
}

function fakeTelegramBot() {
  return {
    start: vi.fn(),
    stop: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    setHandler: vi.fn(),
  };
}

function seedLiveTelegram(inner: RegistryInternals, stop: () => Promise<void>) {
  const outboundHandler = vi.fn();
  inner.bots.set(COMPANY, { stop, sendMessage: vi.fn(async () => {}) });
  inner.liveEventHandlers.set(COMPANY, outboundHandler);
  return outboundHandler;
}

describe("ChannelRegistry.disconnectTelegramCompany", () => {
  it("stops and removes the live bot plus its outbound handler", async () => {
    const { registry, inner } = await makeRealRegistry();
    const stop = vi.fn(async () => {});
    const outboundHandler = seedLiveTelegram(inner, stop);

    await expect(registry.disconnectTelegramCompany(COMPANY)).resolves.toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(registry.getActiveCompanyIds()).not.toContain(COMPANY);
    expect(registry.getTelegramSender(COMPANY)).toBeNull();
    inner.handleLiveEvent({ companyId: COMPANY, type: "activity.logged" });
    expect(outboundHandler).not.toHaveBeenCalled();
  });

  it("swallows bot stop errors and returns false when nothing was registered", async () => {
    const { registry, inner } = await makeRealRegistry();
    seedLiveTelegram(inner, vi.fn(async () => { throw new Error("stop failed"); }));

    await expect(registry.disconnectTelegramCompany(COMPANY)).resolves.toBe(true);
    expect(registry.getActiveCompanyIds()).toEqual([]);
    await expect(registry.disconnectTelegramCompany(COMPANY)).resolves.toBe(false);
  });
});

describe("ChannelRegistry.syncTelegramCompany", () => {
  it("reloads the committed row and connects an enabled channel", async () => {
    const row = { enabled: true, configJson: { botUsername: "new_bot", botTokenSecretId: "sec-new", telegramChatId: 4242 } };
    const q = makeConfigDb([row]);
    const { registry, inner } = await makeRealRegistry(q.db);
    const oldStop = vi.fn(async () => {});
    seedLiveTelegram(inner, oldStop);
    const bot = fakeTelegramBot();
    mocks.createBot.mockResolvedValue(bot);

    await expect(registry.syncTelegramCompany(COMPANY)).resolves.toBe("connected");
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(mocks.createBot).toHaveBeenCalledWith(q.db, COMPANY, "sec-new", "new_bot");
    expect(bot.start).toHaveBeenCalledTimes(1);
    expect(inner.bots.get(COMPANY)).toBe(bot);
    expect(mocks.subscribeLive).toHaveBeenCalledTimes(1);
    expect(mocks.registerCommands).toHaveBeenCalledWith(q.db, COMPANY);
    expect(mocks.registerOutbound).toHaveBeenCalledWith(q.db, COMPANY, 4242);
  });

  it("reloads the committed row and disconnects a disabled channel", async () => {
    const row = { enabled: false, configJson: { botUsername: "new_bot", botTokenSecretId: "sec-new" } };
    const q = makeConfigDb([row]);
    const { registry, inner } = await makeRealRegistry(q.db);
    const oldStop = vi.fn(async () => {});
    seedLiveTelegram(inner, oldStop);

    await expect(registry.syncTelegramCompany(COMPANY)).resolves.toBe("disconnected");
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(mocks.createBot).not.toHaveBeenCalled();
    expect(registry.getActiveCompanyIds()).toEqual([]);
    expect(inner.liveEventHandlers.has(COMPANY)).toBe(false);
  });

  it("leaves the old bot stopped without a leaked poller when creation fails after teardown", async () => {
    const row = { enabled: true, configJson: { botUsername: "new_bot", botTokenSecretId: "sec-new" } };
    const q = makeConfigDb([row]);
    const { registry } = await makeRealRegistry(q.db);
    const oldStop = vi.fn(async () => {});
    seedLiveTelegram(registry as unknown as RegistryInternals, oldStop);
    mocks.createBot.mockRejectedValue(new Error("secret offline"));

    await expect(registry.syncTelegramCompany(COMPANY)).rejects.toThrow("secret offline");
    expect(oldStop).toHaveBeenCalledTimes(1);
    expect(registry.getActiveCompanyIds()).toEqual([]);
    expect(mocks.registerCommands).not.toHaveBeenCalled();
    expect(mocks.registerOutbound).not.toHaveBeenCalled();
  });

  it("serializes concurrent sync mutations for the same company", async () => {
    let active = 0;
    let maxActive = 0;
    const q = makeConfigDb([], async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    });
    const { registry } = await makeRealRegistry(q.db);

    await Promise.all([registry.syncTelegramCompany(COMPANY), registry.syncTelegramCompany(COMPANY)]);
    expect(maxActive).toBe(1);
    expect(q.limit).toHaveBeenCalledTimes(2);
  });
});

describe("ChannelRegistry startup race guards", () => {
  it("skips a stale startup bot when disconnect mutates during config loading", async () => {
    let resolveConfigs!: (rows: Array<{ companyId: string; botTokenSecretId: string; botUsername: string }>) => void;
    mocks.loadBotConfigs.mockImplementation(() => new Promise((resolve) => { resolveConfigs = resolve; }));
    const { registry } = await makeRealRegistry();

    const startPromise = registry.start();
    await registry.disconnectTelegramCompany(COMPANY);
    resolveConfigs([{ companyId: COMPANY, botTokenSecretId: "sec", botUsername: "bot" }]);
    await startPromise;

    expect(mocks.createBot).not.toHaveBeenCalled();
    expect(registry.getActiveCompanyIds()).toEqual([]);
  });

  it("skips a stale startup outbound handler but still accepts unsnapshotted registrations", async () => {
    const { registry, inner } = await makeRealRegistry();
    const snapshotEpoch = registry.getMutationEpoch();
    await registry.disconnectTelegramCompany(COMPANY);

    const staleHandler = vi.fn();
    registry.registerOutboundHandler(COMPANY, staleHandler, snapshotEpoch);
    expect(inner.liveEventHandlers.has(COMPANY)).toBe(false);

    const freshHandler = vi.fn();
    registry.registerOutboundHandler(COMPANY, freshHandler);
    expect(inner.liveEventHandlers.get(COMPANY)).toBe(freshHandler);
  });

  it("makes initOutboundNotifier skip only companies mutated after its config snapshot", async () => {
    const actualOutbound = await vi.importActual<typeof import("../channel/telegram/outbound.js")>("../channel/telegram/outbound.js");
    const { registry, inner } = await makeRealRegistry();
    mocks.getChannel.mockReturnValue(registry);
    let resolveRows!: (rows: Array<Record<string, unknown>>) => void;
    const query = { then: (resolve: (rows: Array<Record<string, unknown>>) => void) => { resolveRows = resolve; } };
    const db = { select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => query) })) })) };

    const initPromise = actualOutbound.initOutboundNotifier(db as never);
    await registry.disconnectTelegramCompany(COMPANY);
    resolveRows([
      { companyId: COMPANY, enabled: true, configJson: { telegramChatId: 42 } },
      { companyId: "company-2", enabled: true, configJson: { telegramChatId: 43 } },
    ]);
    await initPromise;

    expect(inner.liveEventHandlers.has(COMPANY)).toBe(false);
    expect(inner.liveEventHandlers.has("company-2")).toBe(true);
  });

  it("keeps live-event subscription idempotent and resubscribes after stop", async () => {
    const { registry, inner } = await makeRealRegistry();
    inner.subscribeToLiveEvents();
    inner.subscribeToLiveEvents();
    expect(mocks.subscribeLive).toHaveBeenCalledTimes(1);

    await registry.stop();
    inner.subscribeToLiveEvents();
    expect(mocks.subscribeLive).toHaveBeenCalledTimes(2);
  });
});
