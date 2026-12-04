import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clientTerminals, companies, companyMemberships, createDb, type Db } from "@paperclipai/db";
import { createApp } from "../app.js";
import { globalBotTerminalWsRegistry, WS_CLOSE_TERMINAL_REVOKED } from "../realtime/bot-terminal-ws.js";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { ensurePersonalEndpointTables, issuePairingCodeDb, completePairingByCodeDb } from "../services/endpoint-bot-db-store.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const require = createRequire(import.meta.url);
const WebSocketClient = require("ws") as new (
  url: string,
  opts?: { headers?: Record<string, string> },
) => {
  readyState: number;
  close(): void;
  on(event: "open", cb: () => void): void;
  on(event: "message", cb: (data: Buffer) => void): void;
  on(event: "close", cb: (code: number, reason: Buffer) => void): void;
  on(event: "unexpected-response", cb: (_req: unknown, res: IncomingMessage) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
};

const COMPANY_A = "00000000-0000-4000-8000-00000000c101";
const COMPANY_B = "00000000-0000-4000-8000-00000000c102";
const OWNER_USER = "wss-gov-owner";
const ADMIN_USER = "wss-gov-admin";
const MEMBER_USER = "wss-gov-member";
const OTHER_CO_USER = "wss-gov-other";

let db: Db;
let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let app: Awaited<ReturnType<typeof createApp>>;
let httpServer: ReturnType<typeof createServer>;
let liveWss: ReturnType<typeof setupLiveEventsWebSocketServer>;
let wsBaseUrl = "";
let localPluginDir = "";
let sessionUserId: string | null = null;

beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("bot-ws-gov-");
  db = createDb(database.connectionString);
  await ensurePersonalEndpointTables(db);
  await db.insert(companies).values([
    { id: COMPANY_A, name: "Gov A", issuePrefix: "GVA" },
    { id: COMPANY_B, name: "Gov B", issuePrefix: "GVB" },
  ]);
  await db.insert(companyMemberships).values([
    { companyId: COMPANY_A, principalType: "user", principalId: OWNER_USER, status: "active", membershipRole: "member" },
    { companyId: COMPANY_A, principalType: "user", principalId: ADMIN_USER, status: "active", membershipRole: "admin" },
    { companyId: COMPANY_A, principalType: "user", principalId: MEMBER_USER, status: "active", membershipRole: "member" },
    { companyId: COMPANY_B, principalType: "user", principalId: OTHER_CO_USER, status: "active", membershipRole: "owner" },
  ]);
  localPluginDir = await mkdtemp(path.join(tmpdir(), "bot-ws-gov-plugins-"));
  app = await createApp(db, {
    uiMode: "none",
    serverPort: 3100,
    storageService: {} as never,
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    allowedHostnames: [],
    bindHost: "127.0.0.1",
    authReady: true,
    companyDeletionEnabled: false,
    localPluginDir,
    resolveSession: async () => sessionUserId
      ? { session: { id: "s-gov", userId: sessionUserId }, user: { id: sessionUserId, email: "gov@example.com", name: "Gov" } }
      : null,
  });
  httpServer = createServer(app);
  liveWss = setupLiveEventsWebSocketServer(httpServer, db, { deploymentMode: "authenticated" });
  await new Promise<void>((res) => httpServer.listen(0, "127.0.0.1", () => res()));
  wsBaseUrl = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
}, 120_000);

afterAll(async () => {
  await new Promise<void>((res) => liveWss.close(() => res()));
  await new Promise<void>((res) => httpServer.close(() => res()));
  if (app) await app.runtimeShutdown.dispose();
  if (localPluginDir) await rm(localPluginDir, { recursive: true, force: true });
  if (database) await database.cleanup();
}, 120_000);

afterEach(() => {
  globalBotTerminalWsRegistry.clear();
  sessionUserId = null;
});

function connectWs(url: string, headers: Record<string, string>) {
  return new Promise<{
    ws: InstanceType<typeof WebSocketClient>;
    messages: Record<string, unknown>[];
    closed: Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocketClient(url, { headers });
    const messages: Record<string, unknown>[] = [];
    let settled = false;
    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.on("close", (code, reason) => resClose({ code, reason: reason.toString("utf8") }));
    });
    ws.on("message", (data) => messages.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>));
    ws.on("open", () => { settled = true; resolve({ ws, messages, closed }); });
    ws.on("unexpected-response", (_req, res) => { settled = true; reject(new Error(`HTTP_${res.statusCode ?? 0}`)); });
    ws.on("error", (err) => { if (!settled) reject(err); });
  });
}

describe("bot-terminal-ws governance", () => {
  it("enforces owner-only personal_terminal exec push and admin revoke 4003 close", async () => {
    sessionUserId = OWNER_USER;
    const reg = await request(app)
      .post("/api/enterprise-bots/terminals/register")
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_A, kind: "personal_terminal", name: "owner-mac" })
      .expect(201);
    const terminalId = reg.body.terminal.id as string;
    const token = reg.body.token as string;
    const wsUrl = `${wsBaseUrl}/api/enterprise-bots/terminals/${terminalId}/ws`;
    const conn = await connectWs(wsUrl, { Authorization: `Bearer ${token}` });

    // Admin exec -> 403 and 0 frames pushed
    sessionUserId = ADMIN_USER;
    const adminExec = await request(app)
      .post(`/api/enterprise-bots/terminals/${terminalId}/commands`)
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_A, action: "exec" })
      .expect(403);
    expect(adminExec.body.error).toBe("personal_terminal_exec_denied");

    // Member exec -> 403 and 0 frames pushed
    sessionUserId = MEMBER_USER;
    const memberExec = await request(app)
      .post(`/api/enterprise-bots/terminals/${terminalId}/commands`)
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_A, action: "exec" })
      .expect(403);
    expect(memberExec.body.error).toBe("personal_terminal_access_denied");

    // Cross-company exec -> denied and 0 frames pushed
    sessionUserId = OTHER_CO_USER;
    await request(app)
      .post(`/api/enterprise-bots/terminals/${terminalId}/commands`)
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_B, action: "exec" })
      .expect(404);

    await new Promise((r) => setTimeout(r, 40));
    expect(conn.messages).toHaveLength(0);

    // Owner exec -> allowed and pushes terminal.command over WSS
    sessionUserId = OWNER_USER;
    await request(app)
      .post(`/api/enterprise-bots/terminals/${terminalId}/commands`)
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_A, action: "exec" })
      .expect(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(conn.messages).toHaveLength(1);
    expect(conn.messages[0]).toMatchObject({ type: "terminal.command", terminalId, companyId: COMPANY_A, action: "exec" });

    // Admin revoke -> DB sets revokedAt, active WSS closes 4003, reconnect fails 403
    sessionUserId = ADMIN_USER;
    await request(app)
      .post(`/api/enterprise-bots/terminals/${terminalId}/commands`)
      .set("Origin", "http://localhost:3100")
      .send({ companyId: COMPANY_A, action: "revoke" })
      .expect(200);
    await expect(conn.closed).resolves.toEqual({ code: WS_CLOSE_TERMINAL_REVOKED, reason: "terminal_revoked" });

    const [row] = await db.select().from(clientTerminals).where(eq(clientTerminals.id, terminalId));
    expect(row?.revokedAt).not.toBeNull();
    await expect(connectWs(wsUrl, { Authorization: `Bearer ${token}` })).rejects.toThrow("HTTP_403");
  }, 30_000);

  it("isolates personal endpoint task-wake notifications by (companyId, deviceId)", async () => {
    const codeA = await issuePairingCodeDb(db, {
      companyId: COMPANY_A, botName: "ep-a", requestedFolders: [{ path: "/tmp/a", mode: "rw" }],
    });
    const pairA = await completePairingByCodeDb(db, { code: codeA.code, os: "macos", arch: "arm64", detectedClis: ["claude"] });
    const codeB = await issuePairingCodeDb(db, {
      companyId: COMPANY_B, botName: "ep-b", requestedFolders: [{ path: "/tmp/b", mode: "rw" }],
    });
    const pairB = await completePairingByCodeDb(db, { code: codeB.code, os: "macos", arch: "arm64", detectedClis: ["claude"] });

    const wsA = await connectWs(`${wsBaseUrl}/api/endpoints/${pairA.deviceId}/ws`, {
      Authorization: `Bearer ${pairA.deviceToken}`, "X-Company-Id": COMPANY_A,
    });
    const wsB = await connectWs(`${wsBaseUrl}/api/endpoints/${pairB.deviceId}/ws`, {
      Authorization: `Bearer ${pairB.deviceToken}`, "X-Company-Id": COMPANY_B,
    });

    sessionUserId = OWNER_USER;
    const enq = await request(app)
      .post(`/api/companies/${COMPANY_A}/endpoints/${pairA.deviceId}/tasks`)
      .set("Origin", "http://localhost:3100")
      .send({ kind: "list_dir", targetPath: "/tmp/a" })
      .expect(201);

    await new Promise((r) => setTimeout(r, 60));
    expect(wsA.messages).toHaveLength(1);
    expect(wsA.messages[0]).toMatchObject({
      type: "endpoint.tasks_available",
      deviceId: pairA.deviceId,
      taskId: enq.body.taskId,
    });
    expect(wsB.messages).toHaveLength(0);
    wsA.ws.close();
    wsB.ws.close();
  }, 30_000);
});
