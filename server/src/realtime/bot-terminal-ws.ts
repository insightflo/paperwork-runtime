import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { Duplex } from "node:stream";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import { clientTerminals } from "@paperwork/db";
import { logger } from "../middleware/logger.js";
import { redactSecretText } from "../services/bot-audit-sanitize.js";
import { BOT_WS_MAX_ERROR_REPORT_BYTES, BOT_WS_SCHEMA_INFO, endpointFrameSchema, hasSchemaMismatch, sanitizeLinkErrorReport, telemetrySchema, terminalFrameSchema } from "./bot-ws-protocol.js";
import { recordHeartbeatDb } from "../services/endpoint-bot-db-store.js";
import {
  authorizeEndpointWsUpgrade, authorizeTerminalWsUpgrade, matchEndpointWsPath, matchTerminalWsPath, type BotWsAuthSuccess,
} from "./bot-terminal-ws-auth.js";
import { rejectUpgrade, type WsUpgradeHandler } from "./ws-upgrade-router.js";

export const WS_CLOSE_TERMINAL_REVOKED = 4003;
export const WS_CLOSE_SESSION_SUPERSEDED = 4009;
export const BOT_WS_MAX_PAYLOAD_BYTES = 256 * 1024;
const HEALTH_HISTORY_MAX = 20;
const ERROR_REPORT_WINDOW_MS = 60_000;
const ERROR_REPORT_MAX_PER_WINDOW = 10;

interface BotWsSocket {
  readyState: number;
  ping(): void;
  send(data: string): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
  on(event: "pong", listener: () => void): void;
  on(event: "message", listener: (data: Buffer | string) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}
interface BotWsServer {
  clients: Set<BotWsSocket>;
  close(callback?: (err?: Error) => void): void;
  on(event: "connection", listener: (socket: BotWsSocket, req: IncomingMessage) => void): void;
  on(event: "close", listener: () => void): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: BotWsSocket) => void): void;
  emit(event: "connection", ws: BotWsSocket, req: IncomingMessage): boolean;
}

const require = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = require("ws") as {
  WebSocket: { OPEN: number };
  WebSocketServer: new (opts: { noServer: boolean; maxPayload: number }) => BotWsServer;
};

interface SocketEntry {
  socket: BotWsSocket;
  companyId: string;
}

function closeSafely(socket: BotWsSocket, code: number, reason: string) {
  if (socket.readyState !== 0 && socket.readyState !== 1) return;
  try {
    socket.close(code, reason);
  } catch {
    try { socket.terminate(); } catch { /* Best-effort terminate on broken socket. */ }
  }
}
export function createBotTerminalWsRegistry() {
  const terminalSockets = new Map<string, SocketEntry>();
  const endpointSockets = new Map<string, SocketEntry>();
  const endpointKey = (companyId: string, deviceId: string) => `${companyId}\0${deviceId}`;

  function registerInMap(map: Map<string, SocketEntry>, key: string, companyId: string, socket: BotWsSocket): () => void {
    const prev = map.get(key);
    if (prev && prev.socket !== socket) closeSafely(prev.socket, WS_CLOSE_SESSION_SUPERSEDED, "session_superseded");
    const entry: SocketEntry = { socket, companyId };
    map.set(key, entry);
    return () => { if (map.get(key) === entry) map.delete(key); };
  }

  const registerTerminal = (terminalId: string, companyId: string, socket: BotWsSocket) =>
    registerInMap(terminalSockets, terminalId, companyId, socket);
  const registerEndpoint = (companyId: string, deviceId: string, socket: BotWsSocket) =>
    registerInMap(endpointSockets, endpointKey(companyId, deviceId), companyId, socket);

  function pushTerminalCommand(
    terminalId: string,
    payload: { companyId: string; action: "exec" | "stop"; commandId?: string },
  ): boolean {
    const entry = terminalSockets.get(terminalId);
    if (!entry || entry.companyId !== payload.companyId || entry.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    entry.socket.send(JSON.stringify({
      type: "terminal.command", commandId: payload.commandId ?? randomUUID(), terminalId,
      companyId: payload.companyId, action: payload.action, ts: new Date().toISOString(),
    }));
    return true;
  }

  function revokeTerminalSocket(terminalId: string, reason = "terminal_revoked"): number {
    const entry = terminalSockets.get(terminalId);
    if (!entry) return 0;
    terminalSockets.delete(terminalId);
    const wasOpen = entry.socket.readyState === 0 || entry.socket.readyState === 1;
    closeSafely(entry.socket, WS_CLOSE_TERMINAL_REVOKED, reason);
    return wasOpen ? 1 : 0;
  }

  function revokeEndpointSocket(companyId: string, deviceId: string, reason = "endpoint_revoked"): number {
    const key = endpointKey(companyId, deviceId);
    const entry = endpointSockets.get(key);
    if (!entry) return 0;
    endpointSockets.delete(key);
    const wasOpen = entry.socket.readyState === 0 || entry.socket.readyState === 1;
    closeSafely(entry.socket, WS_CLOSE_TERMINAL_REVOKED, reason);
    return wasOpen ? 1 : 0;
  }

  function sendEndpointFrame(companyId: string, deviceId: string, payload: Record<string, unknown>): boolean {
    const entry = endpointSockets.get(endpointKey(companyId, deviceId));
    if (!entry || entry.socket.readyState !== WebSocket.OPEN) return false;
    entry.socket.send(JSON.stringify(payload));
    return true;
  }

  function notifyEndpointTaskAvailable(companyId: string, deviceId: string, taskId: string): boolean {
    return sendEndpointFrame(companyId, deviceId, {
      type: "endpoint.tasks_available", deviceId, taskId, ts: new Date().toISOString(),
    });
  }

  function cancelEndpointTask(companyId: string, deviceId: string, taskId: string): boolean {
    return sendEndpointFrame(companyId, deviceId, {
      type: "endpoint.task_cancel", deviceId, taskId, ts: new Date().toISOString(),
    });
  }

  function clear() {
    terminalSockets.clear();
    endpointSockets.clear();
  }

  return {
    registerTerminal,
    registerEndpoint,
    pushTerminalCommand,
    revokeTerminalSocket,
    revokeEndpointSocket,
    notifyEndpointTaskAvailable,
    cancelEndpointTask,
    activeTerminalCount: () => terminalSockets.size,
    activeEndpointCount: () => endpointSockets.size,
    clear,
  };
}
export const globalBotTerminalWsRegistry = createBotTerminalWsRegistry();

interface IncomingBotRequest extends IncomingMessage {
  paperclipBotWsAuth?: BotWsAuthSuccess;
}

async function persistTerminalHeartbeat(
  db: Db,
  terminalId: string,
  telemetry: z.infer<typeof telemetrySchema> | undefined,
) {
  const seenAt = new Date();
  const [current] = await db
    .select({ healthHistory: clientTerminals.healthHistory })
    .from(clientTerminals)
    .where(eq(clientTerminals.id, terminalId));
  const existing = Array.isArray(current?.healthHistory) ? current.healthHistory : [];
  const next = [...existing, { ts: seenAt.toISOString(), ok: true, rttMs: telemetry?.lastRttMs ?? null }];
  const healthHistory = next.length > HEALTH_HISTORY_MAX ? next.slice(next.length - HEALTH_HISTORY_MAX) : next;
  const patch: Record<string, unknown> = { status: "online", lastHeartbeatAt: seenAt, updatedAt: seenAt, healthHistory };
  if (telemetry !== undefined) patch.telemetry = telemetry;
  await db.update(clientTerminals).set(patch).where(eq(clientTerminals.id, terminalId));
  return seenAt;
}

export function createBotTerminalWsServer(db: Db, registry = globalBotTerminalWsRegistry) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: BOT_WS_MAX_PAYLOAD_BYTES });
  const aliveByClient = new Map<BotWsSocket, boolean>();
  const errorReportQuota = new Map<BotWsSocket, { windowStart: number; count: number }>();
  const schemaMismatchLogged = new Set<BotWsSocket>();
  const pingInterval = setInterval(() => {
    for (const socket of wss.clients) {
      if (!aliveByClient.get(socket)) { socket.terminate(); continue; }
      aliveByClient.set(socket, false);
      socket.ping();
    }
  }, 30_000);

  wss.on("connection", (socket: BotWsSocket, req: IncomingMessage) => {
    const auth = (req as IncomingBotRequest).paperclipBotWsAuth;
    if (!auth) { socket.close(1008, "missing_auth"); return; }

    const unregister = auth.kind === "terminal"
      ? registry.registerTerminal(auth.terminalId, auth.companyId, socket)
      : registry.registerEndpoint(auth.companyId, auth.deviceId, socket);
    aliveByClient.set(socket, true);
    socket.on("pong", () => aliveByClient.set(socket, true));
    socket.on("close", () => { unregister(); aliveByClient.delete(socket); errorReportQuota.delete(socket); schemaMismatchLogged.delete(socket); });
    socket.on("error", (err) => logger.warn({ err: redactSecretText(err.message) }, "bot ws socket error"));

    socket.on("message", (raw) => {
      const rawText = typeof raw === "string" ? raw : raw.toString("utf8");
      const rawBytes = Buffer.byteLength(rawText, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        socket.send(JSON.stringify({ type: "error", code: "invalid_json" }));
        return;
      }
      if (auth.kind === "terminal") {
        const frame = terminalFrameSchema.safeParse(parsed);
        if (!frame.success) { socket.send(JSON.stringify({ type: "error", code: "invalid_frame" })); return; }
        if (frame.data.type === "heartbeat") {
          void persistTerminalHeartbeat(db, auth.terminalId, frame.data.telemetry)
            .then((seenAt) => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: "heartbeat.ack", terminalId: auth.terminalId, ts: seenAt.toISOString(), ok: true, schema: BOT_WS_SCHEMA_INFO }));
              }
            })
            .catch((err) => logger.warn({ err: redactSecretText(String(err)) }, "bot ws terminal heartbeat failed"));
        }
        return;
      }
      if (parsed && typeof parsed === "object" && (parsed as Record<string, unknown>).type === "link.error_report" && rawBytes > BOT_WS_MAX_ERROR_REPORT_BYTES) {
        socket.send(JSON.stringify({ type: "error", code: "error_report_too_large" }));
        return;
      }
      const frame = endpointFrameSchema.safeParse(parsed);
      if (!frame.success) { socket.send(JSON.stringify({ type: "error", code: "invalid_frame" })); return; }
      if (frame.data.type === "link.error_report") {
        const sanitized = sanitizeLinkErrorReport(frame.data, rawBytes);
        if (!sanitized.ok) { socket.send(JSON.stringify({ type: "error", code: sanitized.code })); return; }
        const now = Date.now();
        let quota = errorReportQuota.get(socket);
        if (!quota || now - quota.windowStart >= ERROR_REPORT_WINDOW_MS) quota = { windowStart: now, count: 0 };
        quota.count += 1;
        errorReportQuota.set(socket, quota);
        if (quota.count > ERROR_REPORT_MAX_PER_WINDOW) {
          socket.send(JSON.stringify({ type: "link.error_report.ack", ok: true, throttled: true, ts: new Date().toISOString() }));
          return;
        }
        logger.warn({ companyId: auth.companyId, deviceId: auth.deviceId, ...sanitized.report }, "bot ws endpoint link error report");
        socket.send(JSON.stringify({ type: "link.error_report.ack", ok: true, ts: new Date().toISOString() }));
        return;
      }
      const schemaMismatch = hasSchemaMismatch(frame.data.schema);
      if (schemaMismatch && !schemaMismatchLogged.has(socket)) {
        schemaMismatchLogged.add(socket);
        logger.warn({ companyId: auth.companyId, deviceId: auth.deviceId, clientSchema: frame.data.schema }, "bot ws endpoint schema mismatch");
      }
      void recordHeartbeatDb(db, {
        companyId: auth.companyId, deviceId: auth.deviceId,
        detectedClis: frame.data.detectedClis, pendingOutboxCount: frame.data.pendingOutboxCount,
      })
        .then((view) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "heartbeat.ack", deviceId: auth.deviceId, ts: new Date(view.lastSeenMs).toISOString(), ok: true, schema: BOT_WS_SCHEMA_INFO, schemaMismatch }));
          }
        })
        .catch((err) => logger.warn({ err: redactSecretText(String(err)) }, "bot ws endpoint heartbeat failed"));
    });
  });

  wss.on("close", () => clearInterval(pingInterval));

  const handleUpgrade: WsUpgradeHandler = (req, socket, head, url) => {
    const terminalId = matchTerminalWsPath(url.pathname);
    const deviceId = terminalId ? null : matchEndpointWsPath(url.pathname);
    if (!terminalId && !deviceId) return false;

    const authPromise = terminalId
      ? authorizeTerminalWsUpgrade(db, req, url, terminalId)
      : authorizeEndpointWsUpgrade(db, req, url, deviceId!);

    void authPromise
      .then((auth) => {
        if (!auth.ok) { rejectUpgrade(socket, auth.statusLine, auth.code); return; }
        (req as IncomingBotRequest).paperclipBotWsAuth = auth;
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      })
      .catch((err) => {
        logger.error({ err: redactSecretText(String(err)) }, "bot websocket upgrade error");
        rejectUpgrade(socket, "500 Internal Server Error", "upgrade failed");
      });
    return true;
  };

  function close(callback?: (err?: Error) => void) {
    clearInterval(pingInterval);
    for (const socket of wss.clients) socket.terminate();
    wss.close(callback);
  }

  return { handleUpgrade, close, clients: wss.clients };
}
