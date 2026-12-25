// server/src/__tests__/loopback-listen-setup.test.ts
//
// [purpose] S1-40/S1-41: test servers must not share a port with another
// local program. supertest starts one server per request with listen(0) and
// no host, reads address() in the same tick and then connects to
// 127.0.0.1:<port>. Unless the setup file is registered in
// server/vitest.config.ts, that call binds the IPv6 wildcard and macOS may
// hand out a wildcard port that another local program already holds on
// 127.0.0.1 — that program answers the request instead of the suite's own
// server. These tests pin both sides of the contract: the strict
// single-argument listen(0) is bound to 127.0.0.1 synchronously, while every
// other listen() shape keeps the original Node behavior.

import http from "node:http";
import net from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import express from "express";

const servers: http.Server[] = [];

afterAll(async () => {
  await Promise.allSettled(servers.map((server) => closeServer(server)));
});

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function handler(_req: http.IncomingMessage, res: http.ServerResponse): void {
  res.end("ok");
}

function listen0(): http.Server {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0);
  return server;
}

async function waitListening(server: http.Server): Promise<void> {
  // callers attach within the same tick as their listen() call, so the
  // nextTick 'listening' emission has not fired yet
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

function expectLoopbackAddress(server: http.Server): net.AddressInfo {
  const address = server.address();
  expect(address, "listen(0) must make address() available in the same tick").not.toBeNull();
  const info = address as net.AddressInfo;
  expect(info.address, "listen(0) must bind the IPv4 loopback").toBe("127.0.0.1");
  expect(info.family, "listen(0) must bind IPv4").toBe("IPv4");
  expect(info.port, "listen(0) must receive an ephemeral port").toBeGreaterThan(0);
  return info;
}

describe("loopback listen setup (S1-40/S1-41)", () => {
  it("binds supertest's per-request server to 127.0.0.1", async () => {
    const app = express();
    app.get("/loopback-probe", (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const server = http.createServer(app);
    servers.push(server);
    // supertest calls server.listen(0) itself exactly because address() is
    // still null here, and reads the port back in the same tick. The listen
    // happens while constructing the request, before the response arrives
    // and supertest closes the server again.
    expect(server.address()).toBeNull();
    const probe = request(server).get("/loopback-probe");
    expectLoopbackAddress(server);
    const res = await probe;
    expect(res.status).toBe(200);
  });

  it("makes address() available at once and still fires 'listening'", async () => {
    const server = listen0();
    // no await in between: address() must exist in the same tick as listen(0)
    expectLoopbackAddress(server);
    await waitListening(server);
    expectLoopbackAddress(server);
  });

  it("keeps listen(0, host) asynchronous on the original path", async () => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1");
    // the original lookupAndListen path resolves the host asynchronously, so
    // nothing is bound in the tick the call returns
    expect(server.address()).toBeNull();
    await waitListening(server);
    expect((server.address() as net.AddressInfo).address).toBe("127.0.0.1");
  });

  it("keeps listen(0, callback) on the original synchronous bind", async () => {
    const server = http.createServer(handler);
    servers.push(server);
    let callbackFired = false;
    server.listen(0, () => {
      callbackFired = true;
    });
    expect(server.address()).not.toBeNull();
    await new Promise<void>((resolve) => server.once("listening", resolve));
    expect(callbackFired).toBe(true);
  });

  it("keeps listen({ port: 0 }) on the original synchronous bind", async () => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen({ port: 0 });
    expect(server.address()).not.toBeNull();
    await waitListening(server);
  });

  it("keeps a unix socket path on the original path and reports bind failures as 'error'", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-lb-"));
    const socketPath = path.join(dir, "probe.sock");
    let server: http.Server;
    let second: http.Server;
    try {
      server = http.createServer(handler);
      second = http.createServer(handler);
      servers.push(server, second);
      server.listen(socketPath);
      await waitListening(server);
      expect(server.address()).not.toBeNull();
      // a second bind on the same path must reach the caller as an 'error'
      // event with EADDRINUSE, exactly like without the patch
      const errors: NodeJS.ErrnoException[] = [];
      await new Promise<void>((resolve) => {
        second.once("error", (err) => {
          errors.push(err as NodeJS.ErrnoException);
          resolve();
        });
        second.listen(socketPath);
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]?.code).toBe("EADDRINUSE");
    } finally {
      await closeServer(server);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("runs two listen(0) servers at once on distinct loopback ports", async () => {
    const a = listen0();
    const b = listen0();
    // attach both listeners in the same tick as the listen() calls, before
    // any await can let the nextTick 'listening' emissions pass
    const aListening = waitListening(a);
    const bListening = waitListening(b);
    await aListening;
    await bListening;
    const portA = expectLoopbackAddress(a).port;
    const portB = expectLoopbackAddress(b).port;
    expect(portA).not.toBe(portB);
    for (const port of [portA, portB]) {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
    }
  });

  it("delegates a repeated listen(0) on a listening server to the original error", async () => {
    const server = listen0();
    await waitListening(server);
    let caught: unknown;
    try {
      server.listen(0);
    } catch (err) {
      caught = err;
    }
    expect((caught as NodeJS.ErrnoException | undefined)?.code).toBe("ERR_SERVER_ALREADY_LISTEN");
  });

  it("patches the prototype once per process and exports the original for inspection", async () => {
    // The registered setup file patches net.Server.prototype.listen before
    // this file loads; importing the helper now must neither change nor
    // re-wrap the prototype (Symbol-guarded, once per process).
    const listenBeforeImport = net.Server.prototype.listen;
    const helper = await import("./helpers/loopback-listen-setup.js");
    expect(typeof helper.originalListen).toBe("function");
    // setupFiles ran, so the prototype is the patch, not the pristine original
    expect(listenBeforeImport).not.toBe(helper.originalListen);
    expect((net.Server.prototype as unknown as Record<symbol, unknown>)[helper.LOOPBACK_LISTEN_PATCHED]).toBe(true);
    helper.ensureLoopbackListenPatched();
    expect(net.Server.prototype.listen).toBe(listenBeforeImport);
  });
});
