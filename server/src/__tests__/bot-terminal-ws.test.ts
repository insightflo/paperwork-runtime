import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clientTerminals, companies, createDb, type Db } from "@paperclipai/db";
import { personalEndpointBots } from "@paperclipai/db/schema/personal_endpoint_bots";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import {
  BOT_WS_MAX_PAYLOAD_BYTES,
  globalBotTerminalWsRegistry,
  WS_CLOSE_SESSION_SUPERSEDED,
  WS_CLOSE_TERMINAL_REVOKED,
} from "../realtime/bot-terminal-ws.js";
import { redactSecretText } from "../services/bot-audit-sanitize.js";
import { ensurePersonalEndpointTables } from "../services/endpoint-bot-db-store.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

const require = createRequire(import.meta.url);
const WebSocketClient = require("ws") as new (
  url: string,
  opts?: { headers?: Record<string, string> },
) => {
  readyState: number;
  send(data: string): void;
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
  await ensurePersonalEndpointTables(db);
}, 60_000);

afterAll(async () => {
  await closeDb();
});

afterEach(() => {
  globalBotTerminalWsRegistry.clear();
});

function sha256(v: string) {
  return createHash("sha256").update(v).digest("hex");
}

function connectBotWs(url: string, headers?: Record<string, string>) {
  return new Promise<{
    ws: InstanceType<typeof WebSocketClient>;
    messages: Record<string, unknown>[];
    closed: Promise<{ code: number; reason: string }>;
  }>((resolve, reject) => {
    const ws = new WebSocketClient(url, headers ? { headers } : undefined);
    const messages: Record<string, unknown>[] = [];
    let settled = false;
    const closed = new Promise<{ code: number; reason: string }>((resClose) => {
      ws.on("close", (code, reason) => resClose({ code, reason: reason.toString("utf8") }));
    });
    ws.on("message", (data) => messages.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>));
    ws.on("open", () => { settled = true; resolve({ ws, messages, closed }); });
    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (chunk) => { body += String(chunk); });
      res.on("end", () => {
        settled = true;
        reject(new Error(`HTTP_${res.statusCode ?? 0}:${body}`));
      });
    });
    ws.on("error", (err) => { if (!settled) reject(err); });
  });
}

async function startServer() {
  const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
  const wss = setupLiveEventsWebSocketServer(server, db, { deploymentMode: "authenticated" });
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

describe("bot-terminal-ws", () => {
  it("authenticates terminal WSS with Bearer header, persists heartbeat, rejects query token/bad auth, and supersedes 4009", async () => {
    const [company] = await db.insert(companies).values({ name: "WS Term Co", issuePrefix: "WST" }).returning();
    const termToken = `pcp_term_${"a".repeat(64)}`;
    const [terminal] = await db.insert(clientTerminals).values({
      companyId: company.id,
      kind: "personal_terminal",
      name: "laptop-1",
      ownerUserId: "user-1",
      tokenHash: sha256(termToken),
      transport: "outbound_wss",
      status: "offline",
    }).returning();

    const srv = await startServer();
    try {
      const wsUrl = `${srv.baseUrl}/api/enterprise-bots/terminals/${terminal.id}/ws`;
      await expect(connectBotWs(`${wsUrl}?token=${termToken}`)).rejects.toThrow("HTTP_400:query_token_forbidden");
      await expect(connectBotWs(wsUrl)).rejects.toThrow("HTTP_401:terminal_token_rejected");
      await expect(connectBotWs(wsUrl, { Authorization: "Bearer wrong" })).rejects.toThrow("HTTP_401:terminal_token_rejected");
      await expect(connectBotWs(`${srv.baseUrl}/api/enterprise-bots/terminals/${randomUUID()}/ws`, {
        Authorization: `Bearer ${termToken}`,
      })).rejects.toThrow("HTTP_401:terminal_token_rejected");

      const first = await connectBotWs(wsUrl, { Authorization: `Bearer ${termToken}` });
      first.ws.send(JSON.stringify({
        type: "heartbeat",
        telemetry: { os: "macos", arch: "arm64", daemonVersion: "0.1.0", protocolVersion: 1, lastRttMs: 12 },
      }));
      await new Promise((r) => setTimeout(r, 80));
      expect(first.messages.some((m) => m.type === "heartbeat.ack" && m.ok === true)).toBe(true);

      const [updated] = await db.select().from(clientTerminals).where(eq(clientTerminals.id, terminal.id));
      expect(updated?.status).toBe("online");
      expect(updated?.telemetry).toMatchObject({ os: "macos", lastRttMs: 12 });
      expect(updated?.healthHistory?.length).toBe(1);

      const second = await connectBotWs(wsUrl, { Authorization: `Bearer ${termToken}` });
      await expect(first.closed).resolves.toEqual({ code: WS_CLOSE_SESSION_SUPERSEDED, reason: "session_superseded" });

      // Oversized frame > 256 KiB triggers connection termination by ws maxPayload
      second.ws.send("x".repeat(BOT_WS_MAX_PAYLOAD_BYTES + 128));
      const closedOver = await second.closed;
      expect(closedOver.code).toBe(1009);
    } finally {
      await srv.stop();
    }
  });

  it("closes terminal WSS with 4003 on revoke and rejects revoked reconnect with 403", async () => {
    const [company] = await db.insert(companies).values({ name: "WS Revoke Co", issuePrefix: "WSR" }).returning();
    const termToken = `pcp_term_${"b".repeat(64)}`;
    const [terminal] = await db.insert(clientTerminals).values({
      companyId: company.id,
      kind: "personal_terminal",
      name: "laptop-rev",
      ownerUserId: "user-1",
      tokenHash: sha256(termToken),
      transport: "outbound_wss",
      status: "offline",
    }).returning();

    const srv = await startServer();
    try {
      const wsUrl = `${srv.baseUrl}/api/enterprise-bots/terminals/${terminal.id}/ws`;
      const conn = await connectBotWs(wsUrl, { Authorization: `Bearer ${termToken}` });
      expect(globalBotTerminalWsRegistry.revokeTerminalSocket(terminal.id)).toBe(1);
      await expect(conn.closed).resolves.toEqual({ code: WS_CLOSE_TERMINAL_REVOKED, reason: "terminal_revoked" });

      await db.update(clientTerminals).set({ status: "revoked", revokedAt: new Date() }).where(eq(clientTerminals.id, terminal.id));
      await expect(connectBotWs(wsUrl, { Authorization: `Bearer ${termToken}` })).rejects.toThrow("HTTP_403:terminal_revoked");
    } finally {
      await srv.stop();
    }
  });

  it("authenticates personal endpoint WSS with Bearer + X-Company-Id and rejects wrong company or query token", async () => {
    const [company] = await db.insert(companies).values({ name: "WS Ep Co", issuePrefix: "WSE" }).returning();
    const deviceId = randomUUID();
    const deviceToken = "ep_secret_".padEnd(40, "c");
    await db.insert(personalEndpointBots).values({
      companyId: company.id,
      deviceId,
      botName: "my-mac",
      tokenHash: sha256(deviceToken),
      tokenPreview: "sha256:test",
      os: "macos",
      arch: "arm64",
      detectedClisJson: ["claude"],
      allowedFoldersJson: [{ path: "/tmp/ws", mode: "rw" }],
      pendingOutboxCount: 0,
      lastSeenAt: new Date(),
    });

    const srv = await startServer();
    try {
      const wsUrl = `${srv.baseUrl}/api/endpoints/${deviceId}/ws`;
      await expect(connectBotWs(`${wsUrl}?token=${deviceToken}`, { "X-Company-Id": company.id })).rejects.toThrow("HTTP_400:query_token_forbidden");
      await expect(connectBotWs(wsUrl, { Authorization: `Bearer ${deviceToken}`, "X-Company-Id": randomUUID() })).rejects.toThrow("HTTP_401:invalid_device_credentials");
      await expect(connectBotWs(wsUrl, { Authorization: "Bearer wrong", "X-Company-Id": company.id })).rejects.toThrow("HTTP_401:invalid_device_credentials");

      const conn = await connectBotWs(wsUrl, { Authorization: `Bearer ${deviceToken}`, "X-Company-Id": company.id });
      conn.ws.send(JSON.stringify({ type: "heartbeat", detectedClis: ["claude", "codex"], pendingOutboxCount: 1 }));
      await new Promise((r) => setTimeout(r, 80));
      expect(conn.messages.some((m) => m.type === "heartbeat.ack" && m.deviceId === deviceId)).toBe(true);
      expect(globalBotTerminalWsRegistry.notifyEndpointTaskAvailable(company.id, deviceId, "task-99")).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(conn.messages.some((m) => m.type === "endpoint.tasks_available" && m.taskId === "task-99")).toBe(true);
      conn.ws.close();
    } finally {
      await srv.stop();
    }
  });

  it("redacts pcp_term_, pcp_bot_, pwk_, and Bearer tokens in diagnostic text", () => {
    const out = redactSecretText("err Bearer abc.123 pcp_term_secret123 pcp_bot_secret456 pwk_secret789");
    expect(out).not.toContain("abc.123");
    expect(out).not.toContain("secret123");
    expect(out).not.toContain("secret456");
    expect(out).not.toContain("secret789");
    expect(out).toContain("Bearer [REDACTED]");
  });
});
