import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, companyMemberships, type Db } from "@paperclipai/db";
import { LIVE_EVENT_TYPES, type LiveEvent } from "@paperclipai/shared";
import { publishLiveEvent } from "../services/live-events.js";
import { createSessionTurnRegistry } from "../services/session-turn-registry.js";
import {
  authorizeUpgrade,
  revokeCompanyUserSockets,
  setupLiveEventsWebSocketServer,
  WS_CLOSE_MEMBERSHIP_REVOKED,
} from "../realtime/live-events-ws.js";
import { globalLiveSocketRevocationRegistry } from "../realtime/live-events-revocation.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

const require = createRequire(import.meta.url);
const WebSocketClient = require("ws") as new (
  url: string,
  opts?: { headers?: Record<string, string> },
) => {
  readyState: number;
  OPEN: number;
  close(): void;
  on(event: "open", cb: () => void): void;
  on(event: "message", cb: (data: Buffer) => void): void;
  on(event: "close", cb: (code: number, reason: Buffer) => void): void;
  on(event: "unexpected-response", cb: (_req: unknown, res: IncomingMessage) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
};

let db: Db;
let closeDb: () => Promise<void> | void = () => undefined;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);

afterAll(async () => {
  await closeDb();
});

afterEach(() => {
  globalLiveSocketRevocationRegistry.clear();
});

function connectWs(url: string, userId?: string) {
  return new Promise<{
    ws: InstanceType<typeof WebSocketClient>;
    messages: LiveEvent[];
    closed: Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocketClient(url, userId ? { headers: { "x-test-user": userId } } : undefined);
    const messages: LiveEvent[] = [];
    let settled = false;
    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.on("close", (code, reason) => resClose({ code, reason: reason.toString("utf8") }));
    });
    ws.on("message", (data) => messages.push(JSON.parse(data.toString("utf8")) as LiveEvent));
    ws.on("open", () => {
      settled = true;
      resolve({ ws, messages, closed });
    });
    ws.on("unexpected-response", (_req, res) => {
      settled = true;
      reject(new Error(`HTTP_${res.statusCode ?? 0}`));
    });
    ws.on("error", (err) => {
      if (!settled) reject(err);
    });
  });
}

async function startWsTestServer(deploymentMode: "authenticated" | "local_trusted") {
  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = setupLiveEventsWebSocketServer(server, db, {
    deploymentMode,
    resolveSessionFromHeaders: async (headers) => {
      const uid = headers.get("x-test-user");
      return uid ? ({ user: { id: uid }, session: { id: `sess-${uid}` } } as never) : null;
    },
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `ws://127.0.0.1:${port}`,
    stop: async () => {
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

describe("P1-11 Phase 3.1: LIVE_EVENT_TYPES + SessionTurnRegistry", () => {
  it("exports all required Phase 2/3 LIVE_EVENT_TYPES", () => {
    for (const type of [
      "member.role_updated", "member.revoked",
      "org_memory.proposed", "org_memory.approved",
      "session.turn_started", "session.turn_finished",
    ] as const) {
      expect(LIVE_EVENT_TYPES).toContain(type);
    }
  });

  it("enforces user_directed preemption, conflict rejection, stale turnId protection, and TTL expiry", () => {
    let clock = 1_000;
    const events: LiveEvent[] = [];
    const reg = createSessionTurnRegistry({
      now: () => clock,
      publishEvent: (input) => {
        const ev = { id: events.length + 1, companyId: input.companyId, type: input.type, createdAt: "", payload: input.payload ?? {} };
        events.push(ev);
        return ev;
      },
    });

    const user1 = reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "user_directed", actorType: "user", actorId: "u1", turnId: "t-u1" });
    expect(user1.acquired).toBe(true);
    expect(events.at(-1)?.type).toBe("session.turn_started");

    const user2 = reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "user_directed", actorType: "user", actorId: "u2" });
    expect(user2).toMatchObject({ acquired: false, reason: "active_user_turn_conflict" });

    const bgBlocked = reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "heartbeat", actorType: "agent", actorId: "a1" });
    expect(bgBlocked).toMatchObject({ acquired: false, reason: "active_user_turn_conflict" });

    const otherCompany = reg.tryAcquire({ companyId: "c2", sessionKey: "s1", kind: "user_directed", actorType: "user", actorId: "u1" });
    expect(otherCompany.acquired).toBe(true);

    expect(reg.release("c1", "s1", "t-u1", "completed")?.turnId).toBe("t-u1");
    expect(events.at(-1)).toMatchObject({ type: "session.turn_finished", payload: { turnId: "t-u1", reason: "completed" } });

    const bg1 = reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "cron", actorType: "system", actorId: "cron", turnId: "t-bg1" });
    expect(bg1.acquired).toBe(true);
    expect(reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "wake", actorType: "agent", actorId: "a1" })).toMatchObject({
      acquired: false, reason: "active_turn_conflict",
    });

    const preemptor = reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "user_directed", actorType: "user", actorId: "u1", turnId: "t-u2", ttlMs: 5_000 });
    expect(preemptor.acquired).toBe(true);
    if (preemptor.acquired) expect(preemptor.preempted?.turnId).toBe("t-bg1");
    expect(events.slice(-2)).toMatchObject([
      { type: "session.turn_finished", payload: { turnId: "t-bg1", reason: "preempted", preemptedByTurnId: "t-u2" } },
      { type: "session.turn_started", payload: { turnId: "t-u2", preemptedTurnId: "t-bg1" } },
    ]);

    expect(reg.renew("c1", "s1", "t-bg1", 10_000)).toBeNull();
    expect(reg.release("c1", "s1", "t-bg1", "completed")).toBeNull();
    expect(reg.getActive("c1", "s1")?.turnId).toBe("t-u2");

    expect(reg.renew("c1", "s1", "t-u2", 5_000)?.leaseExpiresAtMs).toBe(6_000);
    clock = 6_000;
    expect(reg.getActive("c1", "s1")).toBeNull();
    expect(events.at(-1)).toMatchObject({ type: "session.turn_finished", payload: { turnId: "t-u2", reason: "expired" } });
    expect(reg.tryAcquire({ companyId: "c1", sessionKey: "s1", kind: "huddle", actorType: "agent", actorId: "a2" }).acquired).toBe(true);
  });
});

describe("P1-11 Phase 3.1: Real HTTP/WS 4003 revocation, 403 reconnect rejection, and local_trusted immunity", () => {
  it("closes revoked/suspended user sockets with 4003, leaves others open, and rejects reconnect with 403", async () => {
    const [c1] = await db.insert(companies).values({ name: "C1", issuePrefix: randomUUID() }).returning();
    const [c2] = await db.insert(companies).values({ name: "C2", issuePrefix: randomUUID() }).returning();
    await db.insert(companyMemberships).values([
      { companyId: c1.id, principalType: "user", principalId: "user-a", status: "active", membershipRole: "member" },
      { companyId: c2.id, principalType: "user", principalId: "user-a", status: "active", membershipRole: "member" },
      { companyId: c1.id, principalType: "user", principalId: "user-b", status: "active", membershipRole: "member" },
      { companyId: c1.id, principalType: "user", principalId: "user-c", status: "active", membershipRole: "member" },
    ]);

    const srv = await startWsTestServer("authenticated");
    try {
      const a1 = await connectWs(`${srv.baseUrl}/api/companies/${c1.id}/events/ws`, "user-a");
      const a2 = await connectWs(`${srv.baseUrl}/api/companies/${c2.id}/events/ws`, "user-a");
      const b1 = await connectWs(`${srv.baseUrl}/api/companies/${c1.id}/events/ws`, "user-b");
      const c1Sock = await connectWs(`${srv.baseUrl}/api/companies/${c1.id}/events/ws`, "user-c");

      publishLiveEvent({ companyId: c1.id, type: "member.revoked", payload: { userId: "user-a" } });
      await expect(a1.closed).resolves.toEqual({ code: WS_CLOSE_MEMBERSHIP_REVOKED, reason: "membership_revoked" });
      expect(b1.ws.readyState).toBe(1);
      expect(a2.ws.readyState).toBe(1);

      publishLiveEvent({ companyId: c1.id, type: "agent.status", payload: { agentId: "ag-1" } });
      publishLiveEvent({ companyId: c2.id, type: "agent.status", payload: { agentId: "ag-2" } });
      await new Promise((r) => setTimeout(r, 30));
      expect(b1.messages.some((m) => m.type === "agent.status")).toBe(true);
      expect(a2.messages.some((m) => m.type === "agent.status")).toBe(true);

      publishLiveEvent({
        companyId: c1.id,
        type: "activity.logged",
        payload: { action: "company_member.updated", details: { principalType: "user", principalId: "user-b", status: "suspended" } },
      });
      await expect(b1.closed).resolves.toEqual({ code: 4003, reason: "membership_suspended" });

      expect(revokeCompanyUserSockets(c1.id, "user-c", "role_demoted")).toBe(1);
      await expect(c1Sock.closed).resolves.toEqual({ code: 4003, reason: "role_demoted" });

      await db.delete(companyMemberships).where(and(eq(companyMemberships.companyId, c1.id), eq(companyMemberships.principalId, "user-a")));
      await db.update(companyMemberships).set({ status: "suspended" }).where(and(eq(companyMemberships.companyId, c1.id), eq(companyMemberships.principalId, "user-b")));

      await expect(connectWs(`${srv.baseUrl}/api/companies/${c1.id}/events/ws`, "user-a")).rejects.toThrow("HTTP_403");
      await expect(connectWs(`${srv.baseUrl}/api/companies/${c1.id}/events/ws`, "user-b")).rejects.toThrow("HTTP_403");

      const authRes = await authorizeUpgrade(
        db,
        { headers: { "x-test-user": "user-b" } } as unknown as IncomingMessage,
        c1.id,
        new URL(`http://localhost/api/companies/${c1.id}/events/ws`),
        {
          deploymentMode: "authenticated",
          resolveSessionFromHeaders: async (h) => ({ user: { id: h.get("x-test-user")! }, session: { id: "s" } } as never),
        },
      );
      expect(authRes).toBeNull();
      a2.ws.close();
    } finally {
      await srv.stop();
    }
  });

  it("keeps local_trusted (board/local-board) sockets immune to revocation", async () => {
    const [company] = await db.insert(companies).values({ name: "Local", issuePrefix: randomUUID() }).returning();
    const srv = await startWsTestServer("local_trusted");
    try {
      const localSock = await connectWs(`${srv.baseUrl}/api/companies/${company.id}/events/ws`);
      expect(revokeCompanyUserSockets(company.id, "board", "membership_revoked")).toBe(0);
      expect(revokeCompanyUserSockets(company.id, "local-board", "membership_revoked")).toBe(0);
      publishLiveEvent({ companyId: company.id, type: "member.revoked", payload: { userId: "board" } });
      publishLiveEvent({ companyId: company.id, type: "agent.status", payload: { ok: true } });
      await new Promise((r) => setTimeout(r, 30));
      expect(localSock.ws.readyState).toBe(1);
      expect(localSock.messages.some((m) => m.type === "agent.status")).toBe(true);
      localSock.ws.close();
    } finally {
      await srv.stop();
    }
  });
});
