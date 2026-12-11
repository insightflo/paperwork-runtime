import express, { type Request } from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import type { AgentMcpAccessPolicy } from "../services/agent-mcp-access-policy.js";
import {
  createEndpointBotPairingService, createMemoryEndpointBotPairingStore, type DetectedCli,
} from "../services/endpoint-bot-pairing.js";
import {
  buildDropInTaskEnvelope, isValidDropInName, listDropInSpecs, type DeviceDropIns, type DropInSpec,
} from "../services/endpoint-dropin-catalog.js";
import { createDropInBridge, TIMEOUT_GRACE_MS, type DropInDispatchInput } from "../services/mcp-gateway/dropin-command-bridge.js";
import { GatewayEngine, MCP_ACCESS_DENIED_CODE, type GatewayPrincipal } from "../services/mcp-gateway/gateway-engine.js";
import { createMemoryLegacySessionStore } from "../services/mcp-gateway/legacy-sessions.js";
import { createRequestStateCodec } from "../services/mcp-gateway/request-state.js";
import { ResumptionCoordinator } from "../services/mcp-gateway/resumption-coordinator.js";
import type { UpstreamPool } from "../services/mcp-gateway/upstream-pool.js";

const spec = {
  id: "dropin:pump.switch", name: "pump.switch", description: "Switch the garden pump.", timeoutMs: 10_000,
  required: { on: { type: "boolean" } }, optional: { level: { type: "integer" }, ratio: { type: "number" } },
} as unknown as DropInSpec;
const device = (clis: unknown[]) => ({ detectedClis: clis });
const rejects = (fn: () => unknown, status: number, text: string) => {
  try { fn(); } catch (error) {
    expect(error).toMatchObject({ status });
    expect((error as Error).message).toContain(text);
    return;
  }
  throw new Error("expected rejection");
};

describe("drop-in name validation", () => {
  it.each(["sensors.read", "pump.switch", "a.b_c.d9"])("accepts %s", (name) => expect(isValidDropInName(name)).toBe(true));
  it.each([
    "system.run", "device.info", "paperwork.sync", "file.read", "link.close", "sensors", "Sensors.read", "sensors.read;id",
    "a..b", "a.b c", "$(id).x", "a.b\n", `${"x".repeat(70)}.read`,
  ])("rejects %j", (name) => expect(isValidDropInName(name)).toBe(false));
});

describe("catalog and envelope", () => {
  it("builds a DB-safe shell_exec envelope for an advertised drop-in", () => {
    expect(buildDropInTaskEnvelope(device([spec]), "pump.switch", { on: true, level: 3 })).toEqual({
      kind: "shell_exec", command: "__paperwork_dropin__:pump.switch", args: [JSON.stringify({ on: true, level: 3 })], timeoutMs: 10_000,
    });
    const bare = { ...spec, id: "dropin:a.b", name: "a.b", timeoutMs: undefined, required: undefined, optional: undefined };
    expect(buildDropInTaskEnvelope(device([bare]), "a.b", {}).timeoutMs).toBe(30_000);
  });

  it.each([
    [{ on: true, level: true }, "level must be integer"], [{ on: true, ratio: false }, "ratio must be number"],
    [{ on: true, level: 1.5 }, "level must be integer"], [{ on: "yes" }, "on must be boolean"],
    [{}, "on is required"], [{ on: true, extra: 1 }, "unknown keys extra"], [{ on: true, ["__proto__"]: 1 }, "unknown keys"],
  ])("rejects params %j", (params, text) => rejects(() => buildDropInTaskEnvelope(device([spec]), "pump.switch", JSON.parse(JSON.stringify(params))), 422, text));

  it("refuses dispatch with 409 unless the device advertises id dropin:<name>", () => {
    rejects(() => buildDropInTaskEnvelope(device(["codex"]), "pump.switch", { on: true }), 409, "dropin_not_advertised");
    rejects(() => buildDropInTaskEnvelope(device([spec]), "pump.other", {}), 409, "dropin_not_advertised");
    rejects(() => buildDropInTaskEnvelope(device([spec]), "system.run", {}), 422, "invalid_dropin_name");
  });

  it("ignores malformed, reserved and duplicate descriptors and keeps heartbeat clis clean", () => {
    const bad = [
      { ...spec, id: "dropin:other.name" }, { ...spec, id: "dropin:system.run", name: "system.run" },
      { ...spec, timeoutMs: 600_001 }, { ...spec, surprise: true }, { id: "dropin:x.y" }, { ...spec, required: { on: { type: "bool" } } },
    ];
    expect(listDropInSpecs([...bad, spec, spec]).map((s) => s.name)).toEqual(["pump.switch"]);
    const store = createMemoryEndpointBotPairingStore();
    const service = createEndpointBotPairingService(store);
    const { code } = service.issuePairingCode({ companyId: "acme", botName: "b", requestedFolders: [{ path: "/w", mode: "rw" }] });
    const { deviceId } = service.completePairing({ code, os: "linux", arch: "x64", detectedClis: [] });
    const beat = service.recordHeartbeat({ companyId: "acme", deviceId, pendingOutboxCount: 0, detectedClis: ["codex", ...bad, spec] as DetectedCli[] });
    expect(beat.detectedClis).toEqual(["codex", spec]);
  });
});

describe("virtual MCP gateway tools", () => {
  const devices: DeviceDropIns[] = [{ companyId: "acme", deviceId: "Dev-1", botName: "garden", commands: [spec] }];
  const dispatched: DropInDispatchInput[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const bridge = createDropInBridge({
    listDevices: async (companyId) => (companyId === "acme" ? devices : []),
    dispatch: async (input) => { dispatched.push(input); return { ok: true, output: "pump on pwk_abcdefghijklmnop12" }; },
    audit: (record) => { audits.push({ ...record }); },
  });
  const coordinator = new ResumptionCoordinator({ codec: createRequestStateCodec({ secretKey: Buffer.alloc(32, 3) }), sweepIntervalMs: 0 });
  const engine = new GatewayEngine({
    pool: {} as UpstreamPool, coordinator, legacySessions: createMemoryLegacySessionStore(), dropInBridge: bridge,
    listConnections: async () => [], resolveAgentPolicy: async () => null, resolveSecretRef: async () => "",
  });
  afterAll(() => coordinator.dispose());
  const rpc = (policy: AgentMcpAccessPolicy | null, method: string, params?: unknown) => {
    const principal: GatewayPrincipal = { tokenId: "tok", companyId: "acme", agentId: "agent-1", policy };
    return engine.handle({ principal, view: { kind: "aggregate" }, body: { jsonrpc: "2.0", id: 1, method, params } });
  };
  const call = (policy: AgentMcpAccessPolicy | null, args: Record<string, unknown>) =>
    rpc(policy, "tools/call", { name: "endpoint_dev_1__pump_switch", arguments: args });

  it("lists endpoint_<deviceSlug>__<command> tools only for allowed servers", async () => {
    const tools = ((await rpc(null, "tools/list")).body?.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["endpoint_dev_1__pump_switch"]);
    expect(tools[0]!.inputSchema).toMatchObject({ type: "object", required: ["on"], additionalProperties: false });
    const denied = (await rpc({ mode: "allowlist", servers: ["alpha"] }, "tools/list")).body?.result as { tools: unknown[] };
    expect(denied.tools).toEqual([]);
    const allowed = (await rpc({ mode: "allowlist", servers: ["endpoint_dev_1"] }, "tools/list")).body?.result as { tools: unknown[] };
    expect(allowed.tools).toHaveLength(1);
  });

  it("dispatches tools/call with the grace-extended timeout and redacts output and audit", async () => {
    const reply = await call({ mode: "denylist", servers: ["other"] }, { on: true });
    const content = (reply.body?.result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(content.startsWith("pump on")).toBe(true);
    expect(content).not.toContain("pwk_abcdefghijklmnop12");
    expect(dispatched.at(-1)).toMatchObject({ companyId: "acme", deviceId: "Dev-1", waitMs: 10_000 + TIMEOUT_GRACE_MS,
      envelope: { kind: "shell_exec", command: "__paperwork_dropin__:pump.switch" } });
    expect(audits.at(-1)).toMatchObject({ outcome: "completed", command: "pump.switch", argKeys: ["on"] });
    expect(JSON.stringify(audits)).not.toContain("pwk_abcdef");
  });

  it("denies tools/call by evaluateAgentMcpAccess before any dispatch", async () => {
    const before = dispatched.length;
    for (const policy of [{ mode: "allowlist", servers: [] }, { mode: "denylist", servers: ["endpoint_dev_1"] }] as AgentMcpAccessPolicy[]) {
      expect((await call(policy, { on: true })).body?.error?.code).toBe(MCP_ACCESS_DENIED_CODE);
    }
    expect(dispatched).toHaveLength(before);
  });

  it("rejects invalid params and unknown tools without dispatching", async () => {
    const before = dispatched.length;
    expect((await call(null, { on: "yes" })).body?.error?.code).toBe(-32602);
    expect((await rpc(null, "tools/call", { name: "endpoint_dev_1__nope", arguments: {} })).body?.error?.code).toBe(-32602);
    expect(dispatched).toHaveLength(before);
  });
});

describe("POST /companies/:companyId/endpoints/:deviceId/dropin/:name", () => {
  const board: Request["actor"] = { type: "board", source: "local_implicit" };
  async function setup(clis: DetectedCli[]) {
    const store = createMemoryEndpointBotPairingStore();
    const service = createEndpointBotPairingService(store);
    const { code } = service.issuePairingCode({ companyId: "acme", botName: "b", requestedFolders: [{ path: "/workspace", mode: "rw" }] });
    const { deviceId } = service.completePairing({ code, os: "linux", arch: "x64", detectedClis: [] });
    service.recordHeartbeat({ companyId: "acme", deviceId, pendingOutboxCount: 0, detectedClis: clis });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = board; next(); });
    app.use("/api", endpointBotRoutes(store));
    app.use(errorHandler);
    return { api: request(app), url: (name: string) => `/api/companies/acme/endpoints/${deviceId}/dropin/${name}` };
  }

  it("routes an advertised drop-in through the approval gate and rejects bad input", async () => {
    const { api, url } = await setup(["codex", spec]);
    const queued = await api.post(url("pump.switch")).send({ params: { on: true } });
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ status: "approval_required", reason: expect.stringContaining("dropin_prefix_spoofing") });
    expect((await api.post(url("pump.switch")).send({ params: { on: 1 } })).status).toBe(422);
    expect((await api.post(url("pump.switch")).send({ params: { on: true }, extra: 1 })).status).toBe(400);
    expect((await api.post(url("pump.other")).send({ params: {} })).status).toBe(409);
    expect((await api.post(url("system.run")).send({})).status).toBe(422);
  });

  it("returns 409 for pre-drop-in bots and 404 for unknown devices", async () => {
    const { api, url } = await setup(["codex"]);
    expect((await api.post(url("pump.switch")).send({ params: { on: true } })).status).toBe(409);
    expect((await api.post("/api/companies/acme/endpoints/missing/dropin/pump.switch").send({})).status).toBe(404);
  });
});
