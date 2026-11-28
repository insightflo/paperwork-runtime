import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QUOTA_ROUTE_VERDICTS, routeQuotaWithEngine, type QuotaRouteRequest,
} from "../services/quota-router-engine-client.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const ENV = "PAPERCLIP_QUOTA_ROUTER_BIN";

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
if (mode === "ok") out({
  selected: { provider: "claude", model: "opus" }, reason: "eligible",
  tried: [{ provider: "claude", model: "opus", reason: "eligible" }],
  earliest_reset_epoch_ms: null,
});
else if (mode === "echo") process.stdout.write(process.env.STUB_OUTPUT || "null");
else if (mode === "badjson") out("not-json{{{");
else if (mode === "badexit") { process.stderr.write("secret-stderr-token"); process.exit(2); }
`;

let dir: string;
let stub: string;
let nonexec: string;
let capturePath: string;

const okResp = () => ({
  selected: { provider: "claude", model: "opus" }, reason: "eligible",
  tried: [{ provider: "claude", model: "opus", reason: "eligible" }],
  earliest_reset_epoch_ms: null,
});
const req = (): QuotaRouteRequest => ({
  primary: { provider: "claude", model: "opus" },
  backup_order: [{ provider: "codex", model: "gpt" }],
  quotas: [{ provider: "claude", model: "opus", observed_at_epoch_ms: 900,
    stale_after_ms: 1000, remaining_pct: 80, hard_limited: true, resets_at_epoch_ms: 5_000 }],
  now_epoch_ms: 1000, min_remaining_pct: 50, allow_unknown_quota: true,
});
const noInput = { ok: false, kind: "invalid_input" } as const;
const noResp = { ok: false, kind: "invalid_response" } as const;
const noEngine = { ok: false, kind: "engine_unavailable" } as const;

async function readCapture(): Promise<{ sub: string; payload: unknown }> {
  return JSON.parse(await readFile(capturePath, "utf8")) as { sub: string; payload: unknown };
}

async function clearCapture(): Promise<void> {
  await rm(capturePath, { force: true });
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/quota-router/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "quota-router-client-"));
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
  vi.stubEnv(ENV, stub);
  vi.stubEnv("STUB_MODE", "ok");
  vi.stubEnv("CAPTURE_PATH", capturePath);
  await rm(capturePath, { force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("routeQuotaWithEngine", () => {
  it("exports the closed 8-verdict vocabulary matching quota-router", () => {
    expect(QUOTA_ROUTE_VERDICTS).toEqual([
      "unknown_quota", "future_timestamp", "stale", "invalid_remaining_pct",
      "hard_limited", "below_threshold", "eligible", "invalid_threshold",
    ]);
  });

  it("auto-resolves the workspace Rust binary when PAPERCLIP_QUOTA_ROUTER_BIN is unset", async () => {
    vi.stubEnv(ENV, undefined);
    expect(await routeQuotaWithEngine(req())).toEqual({
      ok: true,
      result: {
        selected: { provider: "codex", model: "gpt" },
        reason: "eligible",
        tried: [
          { provider: "claude", model: "opus", reason: "hard_limited" },
          { provider: "codex", model: "gpt", reason: "eligible" },
        ],
        earliest_reset_epoch_ms: 5_000,
      },
    });
    expect(await routeQuotaWithEngine({ ...req(), backup_order: [], allow_unknown_quota: false })).toEqual({
      ok: true,
      result: {
        selected: null,
        reason: "hard_limited",
        tried: [{ provider: "claude", model: "opus", reason: "hard_limited" }],
        earliest_reset_epoch_ms: 5_000,
      },
    });
  });

  it("finite out-of-range min_remaining_pct passes through for Rust invalid_threshold", async () => {
    vi.stubEnv(ENV, undefined);
    expect(await routeQuotaWithEngine({ ...req(), min_remaining_pct: -1 })).toEqual({
      ok: true,
      result: { selected: null, reason: "invalid_threshold", tried: [], earliest_reset_epoch_ms: null },
    });
  });

  it("canned binary is authoritative and resident-engine deps are ignored", async () => {
    const getClient = vi.fn();
    const input = req();
    expect(await routeQuotaWithEngine(input, { getClient })).toEqual({ ok: true, result: okResp() });
    expect(getClient).not.toHaveBeenCalled();
    expect(await readCapture()).toEqual({ sub: "select-model", payload: input });
  });

  it("returns a fresh plain result object on each binary invocation", async () => {
    const first = await routeQuotaWithEngine(req());
    const second = await routeQuotaWithEngine(req());
    expect(first).toEqual({ ok: true, result: okResp() });
    expect(second).toEqual({ ok: true, result: okResp() });
    if (first.ok && second.ok) {
      expect(first.result).not.toBe(second.result);
      expect(first.result.tried).not.toBe(second.result.tried);
    }
  });

  it.each<[string, (r: QuotaRouteRequest) => unknown]>([
    ["null input", () => null],
    ["non-object", () => 7],
    ["array input", () => []],
    ["missing primary", (r) => ({ ...r, primary: undefined })],
    ["empty provider", (r) => ({ ...r, primary: { provider: "", model: "m" } })],
    ["non-string model", (r) => ({ ...r, primary: { provider: "a", model: 5 } })],
    ["backup_order missing", (r) => ({ ...r, backup_order: undefined })],
    ["backup_order >64", (r) => ({ ...r, backup_order: Array.from({ length: 65 }, () => ({ provider: "a", model: "b" })) })],
    ["backup element bad", (r) => ({ ...r, backup_order: [{ provider: "a" }] })],
    ["quotas missing", (r) => ({ ...r, quotas: "x" })],
    ["quotas >256", (r) => ({ ...r, quotas: Array.from({ length: 257 }, () => r.quotas[0]) })],
    ["observed non-integer", (r) => ({ ...r, quotas: [{ ...r.quotas[0], observed_at_epoch_ms: 1.5 }] })],
    ["stale non-integer", (r) => ({ ...r, quotas: [{ ...r.quotas[0], stale_after_ms: "1" }] })],
    ["remaining NaN", (r) => ({ ...r, quotas: [{ ...r.quotas[0], remaining_pct: Number.NaN }] })],
    ["hard_limited non-bool", (r) => ({ ...r, quotas: [{ ...r.quotas[0], hard_limited: "yes" }] })],
    ["reset bad", (r) => ({ ...r, quotas: [{ ...r.quotas[0], resets_at_epoch_ms: 2.5 }] })],
    ["now non-integer", (r) => ({ ...r, now_epoch_ms: "1000" })],
    ["min NaN", (r) => ({ ...r, min_remaining_pct: Number.NaN })],
    ["min Infinity", (r) => ({ ...r, min_remaining_pct: Number.POSITIVE_INFINITY })],
    ["allow non-bool", (r) => ({ ...r, allow_unknown_quota: 1 })],
  ])("invalid input (%s) -> invalid_input before binary access", async (_n, make) => {
    expect(await routeQuotaWithEngine(make(req()))).toEqual(noInput);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("unpaired surrogate \"\\uD800\" -> invalid_input before binary access", async () => {
    const input = { ...req(), primary: { provider: "\uD800", model: "m" } };
    expect(await routeQuotaWithEngine(input)).toEqual(noInput);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("supplementary-plane boundary: 128 UTF-8 bytes ok, 129 rejected", async () => {
    const good = { provider: "😀".repeat(32), model: "m" };
    expect((await routeQuotaWithEngine({ ...req(), primary: good })).ok).toBe(true);
    expect((await readCapture()).payload).toMatchObject({ primary: good });
    await clearCapture();
    const bad = { provider: "😀".repeat(32) + "a", model: "m" };
    expect(await routeQuotaWithEngine({ ...req(), primary: bad })).toEqual(noInput);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("NaN-length proxy arrays are invalid_input before binary access", async () => {
    const nanLen = () => new Proxy([] as unknown[], {
      get: (t, p) => (p === "length" ? Number.NaN : Reflect.get(t, p)),
    });
    expect(await routeQuotaWithEngine({ ...req(), quotas: nanLen() })).toEqual(noInput);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("sparse/inherited input elements are invalid_input before binary access", async () => {
    expect(await routeQuotaWithEngine({ ...req(), backup_order: new Array(2) })).toEqual(noInput);
    (Array.prototype as unknown as Record<number, unknown>)[0] = { provider: "a", model: "b" };
    try {
      expect(await routeQuotaWithEngine({ ...req(), quotas: new Array(1) })).toEqual(noInput);
    } finally {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
    expect(existsSync(capturePath)).toBe(false);
  });

  it("fluctuating input getter: single read keeps the first validated value", async () => {
    let n = 0;
    const input = { ...req(),
      get primary() { n += 1; return n === 1 ? { provider: "claude", model: "opus" } : 42; } };
    expect((await routeQuotaWithEngine(input)).ok).toBe(true);
    expect(n).toBe(1);
    expect((await readCapture()).payload).toMatchObject({
      primary: { provider: "claude", model: "opus" },
    });
  });

  it("mutation of caller input after validation cannot alter the sent snapshot", async () => {
    const input = req();
    const pending = routeQuotaWithEngine(input);
    (input as { primary: unknown }).primary = { provider: "evil", model: "x" };
    input.backup_order.length = 0;
    input.quotas[0].provider = "evil";
    await pending;
    expect((await readCapture()).payload).toEqual(req());
  });

  it("throwing input getter -> invalid_input before binary access", async () => {
    const input = { ...req(), get quotas(): unknown { throw new Error("boom"); } };
    expect(await routeQuotaWithEngine(input)).toEqual(noInput);
    expect(existsSync(capturePath)).toBe(false);
  });

  it("fails closed on missing, relative, or non-executable binary paths", async () => {
    vi.stubEnv(ENV, path.join(dir, "does-not-exist"));
    expect(await routeQuotaWithEngine(req())).toEqual(noEngine);
    vi.stubEnv(ENV, "relative/paperclip-quota-router");
    expect(await routeQuotaWithEngine(req())).toEqual(noEngine);
    vi.stubEnv(ENV, nonexec);
    expect(await routeQuotaWithEngine(req())).toEqual(noEngine);
  });

  it("fails closed on non-zero exit instead of using resident-engine deps", async () => {
    vi.stubEnv("STUB_MODE", "badexit");
    const out = await routeQuotaWithEngine(req(), { getClient: vi.fn() });
    expect(out).toEqual(noEngine);
    expect(JSON.stringify(out)).not.toContain("secret-stderr-token");
  });

  it("fails closed on non-JSON stdout instead of using resident-engine deps", async () => {
    vi.stubEnv("STUB_MODE", "badjson");
    expect(await routeQuotaWithEngine(req(), { getClient: vi.fn() })).toEqual(noResp);
  });

  it.each<[string, unknown]>([
    ["non-object", null],
    ["array", []],
    ["selected wrong type", { ...okResp(), selected: 7 }],
    ["selected missing", { reason: "eligible", tried: [], earliest_reset_epoch_ms: null }],
    ["reason outside closed set", { ...okResp(), reason: "ok" }],
    ["tried not array", { ...okResp(), tried: {} }],
    ["tried element malformed", { ...okResp(), tried: [{ provider: "a" }] }],
    ["tried verdict outside set", { ...okResp(), tried: [{ provider: "a", model: "b", reason: "n/a" }] }],
    ["reset non-integer", { ...okResp(), earliest_reset_epoch_ms: 1.5 }],
    ["reset missing", { selected: null, reason: "eligible", tried: [] }],
  ])("malformed binary response (%s) -> invalid_response", async (_n, resp) => {
    vi.stubEnv("STUB_MODE", "echo");
    vi.stubEnv("STUB_OUTPUT", JSON.stringify(resp));
    expect(await routeQuotaWithEngine(req())).toEqual(noResp);
  });
});
