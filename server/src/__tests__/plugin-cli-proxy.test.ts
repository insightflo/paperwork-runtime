import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { Db } from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import {
  pluginCliProxyRoutes, type PluginCliAuditRecord, type PluginCliExecuteInput, type PluginCliProxyRouteDeps,
} from "../routes/plugin-cli-proxy.js";
import { mountGatewayAndPluginRoutes } from "../routes/mount-gateway-and-plugin-routes.js";

type Actor = Request["actor"];
const CO = "co-1";
const NONE: Actor = { type: "none" };
const ADMIN: Actor = { type: "board", source: "local_implicit", isInstanceAdmin: true };
const MEMBER: Actor = { type: "board", source: "session", userId: "u1", companyIds: [CO] };
const memberAccess = { getMembership: async () => ({ status: "active", membershipRole: "member" }), canUser: async () => false };
const manifest = (name: string) => ({ displayName: name, cliCommands: [{ name: "sync", summary: "Sync", usage: "sync [--force]" }] });
const registry = [
  { pluginKey: "acme.on", displayName: "On", status: "ready", manifestJson: manifest("On") },
  { pluginKey: "acme.off", displayName: "Off", status: "disabled", manifestJson: manifest("Off") },
];

function build(actor: Actor, deps: PluginCliProxyRouteDeps = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", pluginCliProxyRoutes(undefined as unknown as Db, { access: memberAccess, listPlugins: async () => registry, ...deps }));
  app.use(errorHandler);
  return app;
}
const exec = (app: express.Express, body: Record<string, unknown> = {}) =>
  request(app).post("/api/plugins/cli/execute").send({ companyId: CO, pluginId: "acme.on", command: "sync", args: [], ...body });

describe("plugin CLI proxy routes", () => {
  it("rejects unauthenticated callers with 401 and non-admins with 403", async () => {
    expect((await request(build(NONE)).get(`/api/plugins/cli/contributions?companyId=${CO}`)).status).toBe(401);
    expect((await exec(build(NONE))).status).toBe(401);
    expect((await request(build(MEMBER)).get(`/api/plugins/cli/contributions?companyId=${CO}`)).status).toBe(403);
    expect((await exec(build(MEMBER))).status).toBe(403);
    expect((await exec(build({ type: "agent", companyId: CO, agentId: "a1" }))).status).toBe(403);
  });

  it("lists enabled and disabled plugin contributions for admins without secrets", async () => {
    const withSecret = [{ ...registry[0]!, manifestJson: { ...manifest("On"), apiToken: "sk-secret" } }, registry[1]!];
    const res = await request(build(ADMIN, { listPlugins: async () => withSecret })).get(`/api/plugins/cli/contributions?companyId=${CO}`);
    expect(res.status).toBe(200);
    expect(res.body.contributions.map((c: { pluginId: string; status: string }) => [c.pluginId, c.status]))
      .toEqual([["acme.on", "ready"], ["acme.off", "disabled"]]);
    expect(res.body.contributions[0].commands).toEqual([{ name: "sync", summary: "Sync", usage: "sync [--force]" }]);
    expect(JSON.stringify(res.body)).not.toContain("sk-secret");
  });

  it("dispatches execute for admins and audits without echoing raw args", async () => {
    const audits: PluginCliAuditRecord[] = [];
    const calls: PluginCliExecuteInput[] = [];
    const app = build(ADMIN, {
      audit: (r) => audits.push(r),
      executor: async (input) => { calls.push(input); return { exitCode: 3, stdout: "out", stderr: "err" }; },
    });
    const res = await exec(app, { args: ["--token=sk-live-123", "SECRET_VALUE"] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ exitCode: 3, stdout: "out", stderr: "err" });
    expect(calls[0]).toMatchObject({ companyId: CO, pluginKey: "acme.on", command: "sync", args: ["--token=sk-live-123", "SECRET_VALUE"] });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ companyId: CO, pluginId: "acme.on", command: "sync", outcome: "ok" });
    expect(typeof audits[0]!.actorId).toBe("string");
    expect(typeof audits[0]!.durationMs).toBe("number");
    expect(JSON.stringify(audits)).not.toMatch(/sk-live-123|SECRET_VALUE/);
  });

  it("validates the body strictly, rejects disabled (409) and unknown (404) plugins", async () => {
    const app = build(ADMIN, { executor: async () => ({ exitCode: 0 }) });
    expect((await exec(app, { extra: true })).status).toBe(400);
    expect((await exec(app, { args: Array.from({ length: 65 }, () => "a") })).status).toBe(400);
    expect((await exec(app, { pluginId: "acme.off" })).status).toBe(409);
    expect((await exec(app, { pluginId: "acme.missing" })).status).toBe(404);
    expect((await exec(app, { command: "nope" })).status).toBe(404);
  });

  it("enforces the per-company rate limit with Retry-After (429)", async () => {
    let t = 1_000;
    const app = build(ADMIN, { now: () => t, rateLimit: { max: 2, windowMs: 10_000 }, executor: async () => ({ exitCode: 0 }) });
    expect((await exec(app)).status).toBe(200);
    expect((await exec(app)).status).toBe(200);
    const limited = await exec(app);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect((await exec(app, { companyId: "co-2" })).status).not.toBe(429);
    t += 10_001;
    expect((await exec(app)).status).toBe(200);
  });

  it("aborts the in-flight execution when the client disconnects", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let aborted!: (v: string) => void;
    const done = new Promise<string>((resolve) => { aborted = resolve; });
    const audits: PluginCliAuditRecord[] = [];
    const app = build(ADMIN, {
      audit: (r) => audits.push(r),
      executor: ({ signal }) => new Promise((_resolve, reject) => {
        started();
        signal.addEventListener("abort", () => { aborted("aborted"); reject(new Error("aborted")); });
      }),
    });
    const server: Server = createServer(app).listen(0);
    try {
      const { port } = server.address() as AddressInfo;
      const payload = JSON.stringify({ companyId: CO, pluginId: "acme.on", command: "sync", args: [] });
      const req = httpRequest({ port, method: "POST", path: "/api/plugins/cli/execute", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } });
      req.on("error", () => undefined);
      req.end(payload);
      await running;
      req.destroy();
      expect(await done).toBe("aborted");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(audits[0]?.outcome).toBe("aborted");
    } finally {
      server.close();
    }
  });

  it("mounts the proxy inside mountGatewayAndPluginRoutes", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = NONE; next(); });
    app.use("/api", mountGatewayAndPluginRoutes(undefined as unknown as Db, { pluginCli: { access: memberAccess, listPlugins: async () => registry } }));
    app.use(errorHandler);
    expect((await request(app).get(`/api/plugins/cli/contributions?companyId=${CO}`)).status).toBe(401);
  });
});
