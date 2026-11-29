import { describe, expect, it } from "vitest";
import { Agent, createServer, get } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import {
  startHttpServerShutdown,
  finishHttpServerShutdownAfterDrain,
  configureHttpServerTransport,
  HTTP_SERVER_HEADERS_TIMEOUT_MS,
  HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS,
} from "../http-transport.js";
import { mountStaticUi } from "../app.js";

describe("configureHttpServerTransport", () => {
  it("sets proxy-safe keep-alive and header timeouts without changing request timeout", () => {
    const server = createServer();
    const requestTimeoutBefore = server.requestTimeout;

    expect(configureHttpServerTransport(server)).toBe(server);
    expect(server.keepAliveTimeout).toBe(HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS);
    expect(server.headersTimeout).toBe(HTTP_SERVER_HEADERS_TIMEOUT_MS);
    expect(HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(120_000);
    expect(HTTP_SERVER_HEADERS_TIMEOUT_MS).toBeGreaterThan(HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS);
    expect(server.requestTimeout).toBe(requestTimeoutBefore);
  });

  it("closes keep-alive sockets that become idle after shutdown starts", async () => {
    let sawRequest!: () => void;
    const requestStarted = new Promise<void>((resolve) => { sawRequest = resolve; });
    const server = createServer((_req, res) => {
      sawRequest();
      setTimeout(() => res.end("ok"), 50);
    });
    server.keepAliveTimeout = HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");
    const agent = new Agent({ keepAlive: true });

    try {
      const response = new Promise<void>((resolve, reject) => {
        const req = get({ host: "127.0.0.1", port: address.port, path: "/", agent }, (res) => {
          res.resume();
          res.on("end", resolve);
        });
        req.on("error", reject);
      });
      await requestStarted;
      const closing = startHttpServerShutdown(server).completion;
      await response;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closing,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("timed out closing server")), 1_500);
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    } finally {
      agent.destroy();
      server.closeAllConnections();
    }
  });

  it("force-closes drained connections that never become idle", async () => {
    let sawRequest!: () => void;
    const requestStarted = new Promise<void>((resolve) => { sawRequest = resolve; });
    const server = createServer((_req, _res) => sawRequest());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server address unavailable");
    const agent = new Agent({ keepAlive: true });

    try {
      const clientFailure = new Promise<void>((resolve) => {
        const req = get({ host: "127.0.0.1", port: address.port, path: "/", agent }, (res) => res.resume());
        req.on("error", () => resolve());
      });
      await requestStarted;
      await finishHttpServerShutdownAfterDrain(startHttpServerShutdown(server), 10);
      await clientFailure;
    } finally {
      agent.destroy();
      server.closeAllConnections();
    }
  });
});

describe("static UI transport caching", () => {
  it("serves fingerprinted assets as immutable and SPA HTML as no-cache", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "paperclip-http-transport-"));
    try {
      const assetsDir = path.join(root, "assets");
      mkdirSync(assetsDir, { recursive: true });
      writeFileSync(path.join(assetsDir, "app.a1b2c3.js"), "export const ok = true;\n", "utf8");

      const app = express();
      mountStaticUi(app, root, "<!doctype html><div id=\"root\">App</div>");

      const asset = await request(app).get("/assets/app.a1b2c3.js").expect(200);
      expect(asset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

      const html = await request(app).get("/workflows/abc").expect(200);
      expect(html.headers["cache-control"]).toBe("no-cache, no-store, must-revalidate");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
