// Portions adapted from get-bb/bb (apps/host-daemon/src/plugin-host-manager.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPluginWorkerAdmissionController,
  isSecretEnvKey,
  sanitizePluginWorkerEnv,
  type PluginWorkerAdmissionController,
} from "../services/plugin-worker-admission.js";

const PLUGIN = "acme.demo";

describe("runInSerialLane", () => {
  it("runs concurrent operations in strict FIFO order without overlap", async () => {
    const admission = createPluginWorkerAdmissionController();
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const op = (name: string, delayMs: number) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      events.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      events.push(`end:${name}`);
      running -= 1;
      return name;
    };

    const results = await Promise.all([
      admission.runInSerialLane(PLUGIN, op("a", 20)),
      admission.runInSerialLane(PLUGIN, op("b", 1)),
      admission.runInSerialLane(PLUGIN, op("c", 5)),
    ]);

    expect(results).toEqual(["a", "b", "c"]);
    expect(maxRunning).toBe(1);
    expect(events).toEqual(["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
  });

  it("keeps the lane alive after a failed operation", async () => {
    const admission = createPluginWorkerAdmissionController();
    const failed = admission.runInSerialLane(PLUGIN, async () => { throw new Error("boom"); });
    const next = admission.runInSerialLane(PLUGIN, async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
  });

  it("lets different plugins run in parallel", async () => {
    const admission = createPluginWorkerAdmissionController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = admission.runInSerialLane("slow", () => gate);
    await expect(admission.runInSerialLane("fast", async () => "fast")).resolves.toBe("fast");
    release();
    await slow;
  });
});

describe("idle eviction, leases and calls", () => {
  let admission: PluginWorkerAdmissionController;
  let onEvict: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    admission = createPluginWorkerAdmissionController();
    onEvict = vi.fn();
  });
  afterEach(() => vi.useRealTimers());

  it("evicts once the idle window elapses with no calls or leases", () => {
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    vi.advanceTimersByTime(999);
    expect(onEvict).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEvict).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("does nothing when idleMs is unset or non-positive", () => {
    for (const idleMs of [undefined, 0]) admission.scheduleIdleEviction(PLUGIN, idleMs, onEvict);
    vi.advanceTimersByTime(60_000);
    expect(onEvict).not.toHaveBeenCalled();
  });

  it("holds eviction while a lease is retained and re-arms on release", () => {
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    const release = admission.retainWorkerLease(PLUGIN, "long-running import");
    expect(admission.activeLeases(PLUGIN)).toBe(1);
    expect(admission.leaseReasons(PLUGIN)).toEqual(["long-running import"]);
    vi.advanceTimersByTime(5_000);
    expect(onEvict).not.toHaveBeenCalled();

    release();
    expect(admission.activeLeases(PLUGIN)).toBe(0);
    vi.advanceTimersByTime(999);
    expect(onEvict).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("reference-counts leases and makes release idempotent", () => {
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    const first = admission.retainWorkerLease(PLUGIN, "a");
    const second = admission.retainWorkerLease(PLUGIN, "b");
    first();
    first();
    expect(admission.activeLeases(PLUGIN)).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(onEvict).not.toHaveBeenCalled();
    second();
    vi.advanceTimersByTime(1_000);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("holds eviction while a call is in flight and re-arms on endCall", () => {
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    admission.beginCall(PLUGIN, "call-1");
    expect(admission.activeCalls(PLUGIN)).toBe(1);
    vi.advanceTimersByTime(5_000);
    expect(onEvict).not.toHaveBeenCalled();

    admission.endCall(PLUGIN, "call-1");
    admission.endCall(PLUGIN, "call-1");
    expect(admission.activeCalls(PLUGIN)).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("abandonCall fires the abort handler once and releases the call", () => {
    const onAbort = vi.fn();
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    admission.beginCall(PLUGIN, "call-1", undefined, onAbort);
    admission.abandonCall(PLUGIN, "call-1");
    admission.abandonCall(PLUGIN, "call-1");
    admission.endCall(PLUGIN, "call-1");
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(admission.activeCalls(PLUGIN)).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(onEvict).toHaveBeenCalledTimes(1);
  });

  it("abandons a tracked call when its AbortSignal fires", () => {
    const [onAbort, controller] = [vi.fn(), new AbortController()];
    admission.beginCall(PLUGIN, "call-1", controller.signal, onAbort);
    controller.abort(new Error("client disconnected"));
    expect(onAbort).toHaveBeenCalledWith(expect.objectContaining({ message: "client disconnected" }));
    expect(admission.activeCalls(PLUGIN)).toBe(0);
  });

  it("does not fire the abort handler for a call that ended normally", () => {
    const [onAbort, controller] = [vi.fn(), new AbortController()];
    admission.beginCall(PLUGIN, "call-1", controller.signal, onAbort);
    admission.endCall(PLUGIN, "call-1");
    controller.abort();
    expect(onAbort).not.toHaveBeenCalled();
  });

  it("withCall tracks the call for its duration, even on failure", async () => {
    let inside = -1;
    await admission.withCall(PLUGIN, async () => { inside = admission.activeCalls(PLUGIN); });
    expect(inside).toBe(1);
    expect(admission.activeCalls(PLUGIN)).toBe(0);
    await expect(admission.withCall(PLUGIN, async () => { throw new Error("rpc failed"); })).rejects.toThrow("rpc failed");
    expect(admission.activeCalls(PLUGIN)).toBe(0);
  });

  it("clearIdleEviction cancels a pending eviction", () => {
    admission.scheduleIdleEviction(PLUGIN, 1_000, onEvict);
    admission.clearIdleEviction(PLUGIN);
    vi.advanceTimersByTime(5_000);
    expect(onEvict).not.toHaveBeenCalled();
  });
});

describe("sanitizePluginWorkerEnv", () => {
  const hostEnv = {
    PATH: "/usr/bin",
    NODE_ENV: "test",
    HOME: "/home/host",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
    TZ: "Asia/Seoul",
    DATABASE_URL: "postgres://secret",
    BETTER_AUTH_SECRET: "auth-secret",
    PAPERWORK_SECRETS_MASTER_KEY: "master-key",
    GITHUB_TOKEN: "ghp_x",
    STRIPE_API_KEY: "sk_x",
    AWS_ACCESS_KEY_ID: "AKIA",
    OPENAI_API_BASE: "https://example.test",
    CUSTOM_FLAG: "1",
  };

  it("strips host secrets and unlisted variables", () => {
    const env = sanitizePluginWorkerEnv(hostEnv);
    const stripped = ["DATABASE_URL", "BETTER_AUTH_SECRET", "PAPERWORK_SECRETS_MASTER_KEY", "GITHUB_TOKEN", "STRIPE_API_KEY", "AWS_ACCESS_KEY_ID", "OPENAI_API_BASE", "CUSTOM_FLAG"];
    for (const key of stripped) expect(env).not.toHaveProperty(key);
  });

  it("keeps safe runtime variables", () => {
    expect(sanitizePluginWorkerEnv(hostEnv)).toEqual({
      PATH: "/usr/bin",
      NODE_PATH: "",
      NODE_ENV: "test",
      HOME: "/home/host",
      TMPDIR: "/tmp",
      LANG: "en_US.UTF-8",
      TZ: "Asia/Seoul",
    });
  });

  it("includes explicitly allowlisted keys and ignores absent ones", () => {
    const env = sanitizePluginWorkerEnv(hostEnv, ["CUSTOM_FLAG", "MISSING"]);
    expect(env.CUSTOM_FLAG).toBe("1");
    expect(env).not.toHaveProperty("MISSING");
    expect(env).not.toHaveProperty("DATABASE_URL");
  });

  it("applies production/UTC defaults when the host does not define them", () => {
    expect(sanitizePluginWorkerEnv({})).toMatchObject({ PATH: "", NODE_ENV: "production", TZ: "UTC" });
  });

  it("classifies secret-shaped keys", () => {
    expect(["DATABASE_URL", "FOO_SECRET_BAR", "X_TOKEN", "MY_API_KEY", "AWS_REGION"].every(isSecretEnvKey)).toBe(true);
    expect(["PATH", "HOME", "TZ"].some(isSecretEnvKey)).toBe(false);
  });
});
