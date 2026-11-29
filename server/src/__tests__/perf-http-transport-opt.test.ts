import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import {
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
