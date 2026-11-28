import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import {
  checkProviderRuntimeBlocklist,
  ProviderRuntimeEngineError,
} from "../services/provider-runtime-engine-client.js";

vi.mock("../services/index.js", () => ({
  instanceSettingsService: () => ({
    getGeneral: vi.fn(), getExperimental: vi.fn(), updateGeneral: vi.fn(),
    updateExperimental: vi.fn(), listCompanyIds: vi.fn(async () => []),
    testLlmStructuredConnection: vi.fn(),
  }),
  logActivity: vi.fn(async () => undefined),
}));

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const ENV = "PAPERCLIP_PROVIDER_RUNTIME_CORE_BIN";

const STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.STUB_MODE || "ok";
const sub = process.argv[2];
let payload = {};
try { payload = JSON.parse(process.argv[3] || "{}"); } catch {}
if (process.env.CAPTURE_PATH) {
  fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({ sub, payload }));
}
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
if (mode === "ok") out({ blocked: false });
else if (mode === "blocked") out({ blocked: true, reason: "rust-arm" });
else if (mode === "reasonnull") out({ blocked: false, reason: null });
else if (mode === "echo") process.stdout.write(process.env.STUB_OUTPUT || "null");
else if (mode === "badjson") out("not-json{{{");
else if (mode === "badexit") { process.stderr.write("secret-stderr-token"); process.exit(2); }
`;

let dir: string;
let stub: string;
let nonexec: string;
let capturePath: string;

const ADMIN = { type: "board", userId: "admin", source: "local_implicit", isInstanceAdmin: true };
const ROUTE = "/api/instance/settings/provider-runtimes/check-blocklist";
const VALID_BODY = {
  provider: "claude",
  version: "1.2.3",
  blocklist: { versions: ["9.x-*"], sha256s: [] },
};

function createApp(actor: any) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", instanceSettingsRoutes({} as any));
  app.use(errorHandler);
  return app;
}

async function readCapture(): Promise<{ sub: string; payload: unknown }> {
  return JSON.parse(await readFile(capturePath, "utf8")) as { sub: string; payload: unknown };
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/provider-runtime-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "provider-runtime-client-"));
  stub = path.join(dir, "stub.cjs");
  await writeFile(stub, STUB, "utf8");
  await chmod(stub, 0o755);
  nonexec = path.join(dir, "nonexec");
  await writeFile(nonexec, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(nonexec, 0o644);
  capturePath = path.join(dir, "capture.json");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv(ENV, stub);
  vi.stubEnv("STUB_MODE", "ok");
  vi.stubEnv("CAPTURE_PATH", capturePath);
  await rm(capturePath, { force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("checkProviderRuntimeBlocklist service", () => {
  const badInputs: Array<[string, unknown]> = [
    ["unknown provider", { ...VALID_BODY, provider: "gpt" }],
    ["non-string provider", { ...VALID_BODY, provider: 7 }],
    ["traversal version ../1.0", { ...VALID_BODY, version: "../1.0" }],
    ["slash version a/b", { ...VALID_BODY, version: "a/b" }],
    ["whitespace-only version", { ...VALID_BODY, version: "   " }],
    ["dot version", { ...VALID_BODY, version: "." }],
    ["dotdot version", { ...VALID_BODY, version: ".." }],
    ["tab version", { ...VALID_BODY, version: "1\t2" }],
    ["newline version", { ...VALID_BODY, version: "1\n2" }],
    ["DEL version", { ...VALID_BODY, version: "a\x7fb" }],
    ["invalid sha256", { ...VALID_BODY, sha256: "deadbeef" }],
    ["non-object blocklist", { ...VALID_BODY, blocklist: ["x"] }],
    ["empty version entry", { ...VALID_BODY, blocklist: { versions: [""], sha256s: [] } }],
    ["non-array versions", { ...VALID_BODY, blocklist: { versions: "1.0", sha256s: [] } }],
    ["sparse versions array", { ...VALID_BODY, blocklist: { versions: new Array(1), sha256s: [] } }],
    ["sparse sha256s array", { ...VALID_BODY, blocklist: { versions: [], sha256s: new Array(1) } }],
    ["bad sha256s entry", { ...VALID_BODY, blocklist: { versions: [], sha256s: ["zz"] } }],
    ["missing body", undefined],
  ];

  it.each(badInputs)("rejects %s fail-closed before binary access", async (_label, input) => {
    await expect(checkProviderRuntimeBlocklist(input)).rejects.toMatchObject({
      name: "ProviderRuntimeEngineError",
      reason: "invalid_input",
    });
    expect(existsSync(capturePath)).toBe(false);
  });

  it("auto-resolves the workspace Rust binary when PAPERCLIP_PROVIDER_RUNTIME_CORE_BIN is unset", async () => {
    vi.stubEnv(ENV, undefined);
    await expect(checkProviderRuntimeBlocklist(VALID_BODY)).resolves.toEqual({ blocked: false });
    await expect(checkProviderRuntimeBlocklist({ ...VALID_BODY, version: "9.x-1" }))
      .resolves.toEqual({ blocked: true });
  });

  it("canned binary is authoritative and resident-engine injection is ignored", async () => {
    vi.stubEnv("STUB_MODE", "blocked");
    const engineClient = { call: vi.fn() };
    const input = { ...VALID_BODY, sha256: "a".repeat(64) };
    await expect(checkProviderRuntimeBlocklist(input, { engineClient: engineClient as any, timeoutMs: 5_000 }))
      .resolves.toEqual({ blocked: true, reason: "rust-arm" });
    expect(engineClient.call).not.toHaveBeenCalled();
    expect(await readCapture()).toEqual({ sub: "check-blocklist", payload: input });
  });

  it.each<[string, string, string, unknown]>([
    ["non-JSON stdout", "badjson", "invalid_response", undefined],
    ["malformed boolean", "echo", "invalid_response", { blocked: "no" }],
    ["malformed reason", "echo", "invalid_response", { blocked: false, reason: 123 }],
    ["null reply", "echo", "invalid_response", null],
    ["non-zero exit", "badexit", "rpc_error", undefined],
  ])("fails closed on %s", async (_label, mode, reason, output) => {
    vi.stubEnv("STUB_MODE", mode);
    if (output !== undefined) vi.stubEnv("STUB_OUTPUT", JSON.stringify(output));
    const err = await checkProviderRuntimeBlocklist(VALID_BODY).catch((error) => error);
    expect(err).toBeInstanceOf(ProviderRuntimeEngineError);
    expect(err).toMatchObject({ reason });
    expect(err.message).not.toContain("secret-stderr-token");
  });

  it("fails closed on missing, relative, or non-executable binary paths", async () => {
    vi.stubEnv(ENV, path.join(dir, "does-not-exist"));
    await expect(checkProviderRuntimeBlocklist(VALID_BODY)).rejects.toMatchObject({ reason: "engine_unavailable" });
    vi.stubEnv(ENV, "relative/paperclip-provider-runtime-core");
    await expect(checkProviderRuntimeBlocklist(VALID_BODY)).rejects.toMatchObject({ reason: "engine_unavailable" });
    vi.stubEnv(ENV, nonexec);
    await expect(checkProviderRuntimeBlocklist(VALID_BODY)).rejects.toMatchObject({ reason: "rpc_error" });
  });
});

describe("POST /instance/settings/provider-runtimes/check-blocklist", () => {
  it.each<[string, unknown]>([
    ["unknown provider", { provider: "gpt", version: "1", blocklist: { versions: [], sha256s: [] } }],
    ["dot version", { ...VALID_BODY, version: "." }],
    ["tab version", { ...VALID_BODY, version: "1\t2" }],
    ["null versions entry", { ...VALID_BODY, blocklist: { versions: [null], sha256s: [] } }],
  ])("returns 400 on %s without touching the binary", async (_label, body) => {
    const res = await request(createApp(ADMIN)).post(ROUTE).send(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "Invalid provider runtime blocklist request" });
    expect(existsSync(capturePath)).toBe(false);
  });

  it.each([
    ["unauthenticated", { type: "none" }],
    ["non-admin board", { type: "board", userId: "u1", source: "session", isInstanceAdmin: false, companyIds: ["c1"] }],
    ["agent-bearer", { type: "agent", agentId: "a1", companyId: "c1", source: "agent_key" }],
  ])("rejects %s with 403 before binary access", async (_label, actor) => {
    const res = await request(createApp(actor)).post(ROUTE).send(VALID_BODY);
    expect(res.status).toBe(403);
    expect(existsSync(capturePath)).toBe(false);
  });

  it.each<[string, () => void]>([
    ["missing binary", () => vi.stubEnv(ENV, path.join(dir, "does-not-exist"))],
    ["relative binary path", () => vi.stubEnv(ENV, "relative/paperclip-provider-runtime-core")],
    ["non-JSON stdout", () => vi.stubEnv("STUB_MODE", "badjson")],
    ["non-zero exit", () => vi.stubEnv("STUB_MODE", "badexit")],
    ["malformed reply", () => {
      vi.stubEnv("STUB_MODE", "echo");
      vi.stubEnv("STUB_OUTPUT", JSON.stringify({ blocked: "no" }));
    }],
  ])("returns sanitized 503 on %s", async (_label, setup) => {
    setup();
    const res = await request(createApp(ADMIN)).post(ROUTE).send(VALID_BODY);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Provider runtime blocklist check unavailable" });
    expect(res.body).not.toHaveProperty("blocked");
    expect(JSON.stringify(res.body)).not.toContain("secret-stderr-token");
  });

  it("returns advisory blocked verdict with reason through the strict binary path", async () => {
    vi.stubEnv("STUB_MODE", "blocked");
    const res = await request(createApp(ADMIN)).post(ROUTE).send(VALID_BODY);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ advisory: true, blocked: true, reason: "rust-arm" });
    expect(await readCapture()).toEqual({
      sub: "check-blocklist",
      payload: { ...VALID_BODY, sha256: "" },
    });
  });

  it("returns advisory unblocked verdict when the binary replies reason:null", async () => {
    vi.stubEnv("STUB_MODE", "reasonnull");
    const res = await request(createApp(ADMIN)).post(ROUTE).send(VALID_BODY);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toEqual({ advisory: true, blocked: false });
  });
});
