import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { companies, companyMemberships, createDb } from "@paperclipai/db";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { attachWsUpgradeRouter, rejectUpgrade } from "../realtime/ws-upgrade-router.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const require = createRequire(import.meta.url);
const WebSocketClient = require("ws") as new (
  url: string,
  opts?: { headers?: Record<string, string> },
) => {
  close(): void;
  on(event: "open", cb: () => void): void;
  on(event: "unexpected-response", cb: (_req: unknown, res: IncomingMessage) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
};

function makeFakeSocket() {
  const writes: string[] = [];
  let destroyed = false;
  const socket = {
    get destroyed() {
      return destroyed;
    },
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
    destroy() {
      destroyed = true;
    },
  };
  return { socket: socket as unknown as Duplex, writes, isDestroyed: () => destroyed };
}

describe("ws-upgrade-router", () => {
  it("dispatches to the first matching handler and skips subsequent handlers", () => {
    const server = new EventEmitter() as unknown as ReturnType<typeof createServer>;
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const detach = attachWsUpgradeRouter(server, [first, second]);

    const fake = makeFakeSocket();
    server.emit("upgrade", { url: "/api/enterprise-bots/terminals/123/ws" } as IncomingMessage, fake.socket, Buffer.alloc(0));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(fake.isDestroyed()).toBe(false);
    expect(fake.writes).toEqual([]);
    detach();
  });

  it("falls through to later handlers when earlier handlers return false", () => {
    const server = new EventEmitter() as unknown as ReturnType<typeof createServer>;
    const first = vi.fn(() => false);
    const second = vi.fn((_req, _socket, _head, url: URL) => url.pathname === "/api/endpoints/dev-1/ws");
    const detach = attachWsUpgradeRouter(server, [first, second]);

    const fake = makeFakeSocket();
    server.emit("upgrade", { url: "/api/endpoints/dev-1/ws" } as IncomingMessage, fake.socket, Buffer.alloc(0));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(fake.isDestroyed()).toBe(false);
    detach();
  });

  it("destroys unmatched sockets only after all handlers return false", () => {
    const server = new EventEmitter() as unknown as ReturnType<typeof createServer>;
    const first = vi.fn(() => false);
    const second = vi.fn(() => false);
    const detach = attachWsUpgradeRouter(server, [first, second]);

    const fake = makeFakeSocket();
    server.emit("upgrade", { url: "/unknown/ws" } as IncomingMessage, fake.socket, Buffer.alloc(0));

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(fake.isDestroyed()).toBe(true);
    detach();
  });

  it("rejects missing URLs with 400 Bad Request", () => {
    const server = new EventEmitter() as unknown as ReturnType<typeof createServer>;
    const handler = vi.fn(() => true);
    const detach = attachWsUpgradeRouter(server, [handler]);

    const fake = makeFakeSocket();
    server.emit("upgrade", { url: undefined } as IncomingMessage, fake.socket, Buffer.alloc(0));

    expect(handler).not.toHaveBeenCalled();
    expect(fake.writes[0]).toContain("HTTP/1.1 400 Bad Request");
    expect(fake.writes[0]).toContain("missing url");
    expect(fake.isDestroyed()).toBe(true);
    detach();
  });

  it("sanitizes CRLF in rejectUpgrade status and message", () => {
    const fake = makeFakeSocket();
    rejectUpgrade(fake.socket, "400 Bad\r\nRequest", "bad\r\nmessage");
    expect(fake.writes[0]).toBe("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\nbad message");
    expect(fake.isDestroyed()).toBe(true);
  });

  it("preserves live-events WebSocket connections via the upgrade router", async () => {
    const database = await startEmbeddedPostgresTestDatabase("ws-upgrade-router-");
    const db = createDb(database.connectionString);
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Router Co", issuePrefix: "RTR" });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "user-router",
      status: "active",
      membershipRole: "member",
    });

    const server = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const wss = setupLiveEventsWebSocketServer(server, db, {
      deploymentMode: "authenticated",
      resolveSessionFromHeaders: async (headers) => {
        const uid = headers.get("x-test-user");
        return uid ? ({ user: { id: uid }, session: { id: "s1" } } as never) : null;
      },
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const port = (server.address() as AddressInfo).port;

    try {
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocketClient(`ws://127.0.0.1:${port}/api/companies/${companyId}/events/ws`, {
          headers: { "x-test-user": "user-router" },
        });
        ws.on("open", () => {
          ws.close();
          resolve();
        });
        ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP_${res.statusCode ?? 0}`)));
        ws.on("error", reject);
      });
    } finally {
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
      await database.cleanup();
    }
  }, 60_000);
});
