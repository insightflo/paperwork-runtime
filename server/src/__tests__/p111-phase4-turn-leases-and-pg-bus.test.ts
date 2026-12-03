import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  applyPendingMigrations,
  companies,
  createDb,
  getEmbeddedPostgresTestSupport,
  inspectMigrations,
  sessionTurnLeases,
  startEmbeddedPostgresTestDatabase,
  type Db,
} from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import {
  publishLiveEvent,
  registerLiveEventTransport,
  subscribeCompanyLiveEvents,
} from "../services/live-events.js";
import {
  isLiveEventsPgNotifyEnabled,
  maybeStartLiveEventsPgBus,
  resolveLiveEventsPgChannel,
  startLiveEventsPgBus,
} from "../services/live-events-pg-bus.js";
import { createDbSessionTurnRegistry } from "../services/session-turn-db-store.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("P1-11 Phase 4: 0149 migration + durable session_turn_leases + PG live-events bus", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: Db;
  let connectionString = "";

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-p111-p4-");
    connectionString = temp.connectionString;
    db = createDb(connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(sessionTurnLeases);
  });

  afterAll(async () => {
    const client = (db as unknown as { $client?: { end?: (o?: { timeout?: number }) => Promise<void> } }).$client;
    await client?.end?.({ timeout: 2 }).catch(() => {});
    await temp?.cleanup();
  });

  it("applies migration 0149 cleanly and re-running migrator is an idempotent no-op", async () => {
    const stateBefore = await inspectMigrations(connectionString);
    expect(stateBefore.status).toBe("upToDate");
    expect(stateBefore.appliedMigrations).toContain("0149_p111_multi_user_workspace.sql");

    await applyPendingMigrations(connectionString);
    const stateAfter = await inspectMigrations(connectionString);
    expect(stateAfter.status).toBe("upToDate");
    if (stateAfter.status === "upToDate") {
      expect(stateAfter.appliedMigrations).toContain("0149_p111_multi_user_workspace.sql");
    }
  });

  it("serializes concurrent cross-instance tryAcquire with zero 23505 races", async () => {
    const [company] = await db.insert(companies).values({ name: "Lease Co", issuePrefix: randomUUID() }).returning();
    const regA = createDbSessionTurnRegistry(db, { publishEvent: (i) => ({ id: 1, companyId: i.companyId, type: i.type, createdAt: "", payload: i.payload ?? {} }) });
    const regB = createDbSessionTurnRegistry(db, { publishEvent: (i) => ({ id: 1, companyId: i.companyId, type: i.type, createdAt: "", payload: i.payload ?? {} }) });

    const [resA, resB] = await Promise.all([
      regA.tryAcquire({ companyId: company.id, sessionKey: "agent-1:main", kind: "heartbeat", actorType: "agent", actorId: "a1", turnId: "t-a" }),
      regB.tryAcquire({ companyId: company.id, sessionKey: "agent-1:main", kind: "wake", actorType: "agent", actorId: "a2", turnId: "t-b" }),
    ]);

    const acquired = [resA, resB].filter((r) => r.acquired);
    const conflicts = [resA, resB].filter((r) => !r.acquired);
    expect(acquired).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    if (!conflicts[0]!.acquired) {
      expect(conflicts[0]!.reason).toBe("active_turn_conflict");
    }
  });

  it("supports user_directed preemption with post-commit events and rejects preempting user_directed", async () => {
    const [company] = await db.insert(companies).values({ name: "Preempt Co", issuePrefix: randomUUID() }).returning();
    const events: Array<{ type: string; payload: Record<string, unknown>; activeTurnIdInDb: string | null }> = [];
    let reg!: ReturnType<typeof createDbSessionTurnRegistry>;

    const recordPublish = (input: { companyId: string; type: any; payload?: Record<string, unknown> }) => {
      const ev = { id: events.length + 1, companyId: input.companyId, type: input.type, createdAt: "", payload: input.payload ?? {} };
      events.push({ type: input.type, payload: ev.payload, activeTurnIdInDb: null });
      return ev;
    };

    reg = createDbSessionTurnRegistry(db, { publishEvent: recordPublish });
    const bg = await reg.tryAcquire({ companyId: company.id, sessionKey: "sess-1", kind: "heartbeat", actorType: "agent", actorId: "ag-1", turnId: "t-bg" });
    expect(bg.acquired).toBe(true);

    const user = await reg.tryAcquire({ companyId: company.id, sessionKey: "sess-1", kind: "user_directed", actorType: "user", actorId: "u-1", turnId: "t-user" });
    expect(user.acquired).toBe(true);
    if (user.acquired) expect(user.preempted?.turnId).toBe("t-bg");

    expect(events.slice(-2)).toMatchObject([
      { type: "session.turn_finished", payload: { turnId: "t-bg", reason: "preempted", preemptedByTurnId: "t-user" } },
      { type: "session.turn_started", payload: { turnId: "t-user", preemptedTurnId: "t-bg" } },
    ]);

    const active = await reg.getActive(company.id, "sess-1");
    expect(active?.turnId).toBe("t-user");

    const secondUser = await reg.tryAcquire({ companyId: company.id, sessionKey: "sess-1", kind: "user_directed", actorType: "user", actorId: "u-2" });
    expect(secondUser).toMatchObject({ acquired: false, reason: "active_user_turn_conflict" });
  });

  it("enforces turnId fencing on renew/release, sweeps expired leases, and isolates companies", async () => {
    const [c1] = await db.insert(companies).values({ name: "Iso 1", issuePrefix: randomUUID() }).returning();
    const [c2] = await db.insert(companies).values({ name: "Iso 2", issuePrefix: randomUUID() }).returning();
    let clock = 10_000;
    const events: LiveEvent[] = [];
    const reg = createDbSessionTurnRegistry(db, {
      now: () => clock,
      publishEvent: (i) => {
        const ev = { id: events.length + 1, companyId: i.companyId, type: i.type, createdAt: "", payload: i.payload ?? {} };
        events.push(ev);
        return ev;
      },
    });

    const a1 = await reg.tryAcquire({ companyId: c1.id, sessionKey: "shared-key", kind: "cron", actorType: "system", actorId: "cron", turnId: "t1", ttlMs: 5_000 });
    const a2 = await reg.tryAcquire({ companyId: c2.id, sessionKey: "shared-key", kind: "cron", actorType: "system", actorId: "cron", turnId: "t2", ttlMs: 5_000 });
    expect(a1.acquired).toBe(true);
    expect(a2.acquired).toBe(true);

    expect(await reg.renew(c1.id, "shared-key", "wrong-turn", 10_000)).toBeNull();
    expect(await reg.release(c1.id, "shared-key", "wrong-turn", "completed")).toBeNull();
    expect((await reg.renew(c1.id, "shared-key", "t1", 5_000))?.leaseExpiresAtMs).toBe(15_000);
    expect(await reg.listActiveForCompany(c1.id)).toHaveLength(1);

    clock = 15_000;
    const swept = await reg.sweepExpired(c1.id);
    expect(swept).toHaveLength(1);
    expect(swept[0]!.turnId).toBe("t1");
    expect(events.at(-1)).toMatchObject({ type: "session.turn_finished", payload: { turnId: "t1", reason: "expired" } });
    expect(await reg.getActive(c1.id, "shared-key")).toBeNull();

    const reacquired = await reg.tryAcquire({ companyId: c1.id, sessionKey: "shared-key", kind: "wake", actorType: "agent", actorId: "ag", turnId: "t3" });
    expect(reacquired.acquired).toBe(true);
    expect((await reg.release(c1.id, "shared-key", "t3", "cancelled"))?.turnId).toBe("t3");
  });

  it("defaults PAPERCLIP_LIVE_EVENTS_PG_NOTIFY to OFF and relays cross-instance NOTIFY without echo loops", async () => {
    const prev = process.env.PAPERCLIP_LIVE_EVENTS_PG_NOTIFY;
    delete process.env.PAPERCLIP_LIVE_EVENTS_PG_NOTIFY;
    try {
      expect(isLiveEventsPgNotifyEnabled()).toBe(false);
      expect(maybeStartLiveEventsPgBus(db)).toBeNull();
      expect(isLiveEventsPgNotifyEnabled({ PAPERCLIP_LIVE_EVENTS_PG_NOTIFY: "true" })).toBe(true);
      expect(isLiveEventsPgNotifyEnabled({ PAPERCLIP_LIVE_EVENTS_PG_NOTIFY: "1" })).toBe(true);
      expect(resolveLiveEventsPgChannel("bad-channel!")).toBe("paperclip_live_events");
    } finally {
      if (prev !== undefined) process.env.PAPERCLIP_LIVE_EVENTS_PG_NOTIFY = prev;
    }

    const channelName = `p111_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const receivedByA: LiveEvent[] = [];
    const receivedLocallyOnB: LiveEvent[] = [];
    const remoteHooksA = new Set<(ev: LiveEvent) => void>();
    const unsubLocalB = subscribeCompanyLiveEvents("comp-relay", (ev) => receivedLocallyOnB.push(ev));

    const busA = await startLiveEventsPgBus({
      connectionString,
      channelName,
      instanceId: "inst-a",
      onRemoteEvent: (ev) => receivedByA.push(ev),
      registerTransport: (hook) => {
        remoteHooksA.add(hook);
        return () => remoteHooksA.delete(hook);
      },
    });
    const busB = await startLiveEventsPgBus({
      connectionString,
      channelName,
      instanceId: "inst-b",
      registerTransport: registerLiveEventTransport,
    });

    try {
      publishLiveEvent({ companyId: "comp-relay", type: "session.turn_started", payload: { turnId: "from-b" } });
      await new Promise((r) => setTimeout(r, 150));

      expect(receivedByA).toHaveLength(1);
      expect(receivedByA[0]).toMatchObject({ companyId: "comp-relay", type: "session.turn_started", payload: { turnId: "from-b" } });
      // Local B received its own publishLiveEvent once; PG self-echo was dropped (not delivered twice).
      expect(receivedLocallyOnB).toHaveLength(1);

      const syntheticFromA: LiveEvent = {
        id: 999,
        companyId: "comp-relay",
        type: "session.turn_finished",
        createdAt: new Date().toISOString(),
        payload: { turnId: "from-a" },
      };
      for (const hook of remoteHooksA) hook(syntheticFromA);
      await new Promise((r) => setTimeout(r, 150));

      // Bus A dropped its own originId; Bus B delivered it locally without re-notifying Bus A.
      expect(receivedByA).toHaveLength(1);
      expect(receivedLocallyOnB).toHaveLength(2);
      expect(receivedLocallyOnB[1]).toMatchObject({ companyId: "comp-relay", type: "session.turn_finished", payload: { turnId: "from-a" } });
    } finally {
      unsubLocalB();
      await busA.stop();
      await busB.stop();
    }
  });
});
