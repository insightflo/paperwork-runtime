// Portions adapted from get-bb/bb (apps/host-daemon/src/plugin-host-manager.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

/**
 * Plugin worker admission: per-plugin serial lanes, reference-counted worker
 * leases, in-flight call tracking, idle eviction, and spawn-env sanitization.
 *
 * Idle eviction is armed only while a plugin has zero active calls AND zero
 * active leases, so a long-running host operation can pin a worker alive.
 */

export type WorkerLeaseRelease = () => void;

/** Variables a plugin worker may inherit from the host without an explicit allowlist. */
const SAFE_WORKER_ENV_KEYS = ["PATH", "NODE_PATH", "NODE_ENV", "HOME", "TMPDIR", "LANG", "TZ"] as const;

/** Host secret shapes that are never inherited implicitly (defense in depth). */
const SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /^DATABASE_URL$/i,
  /^BETTER_AUTH_/i,
  /^PAPERWORK_SECRETS_/i,
  /^AWS_/i,
  /^OPENAI_/i,
  /SECRET/i,
  /TOKEN/i,
  /API_?KEY/i,
  /PASSWORD/i,
];

export function isSecretEnvKey(key: string): boolean {
  return SECRET_ENV_PATTERNS.some((pattern) => pattern.test(key));
}

/**
 * Build the environment for a plugin worker child. Host secrets are never
 * spread in: only safe runtime variables plus explicitly allowlisted keys
 * (an operator decision, so an allowlisted key wins over the secret patterns).
 */
export function sanitizePluginWorkerEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  allowlist: readonly string[] = [],
): Record<string, string> {
  const env: Record<string, string> = {};
  const allowed = new Set(allowlist);
  for (const key of SAFE_WORKER_ENV_KEYS) {
    const value = baseEnv[key];
    if (value !== undefined && !isSecretEnvKey(key)) env[key] = value;
  }
  for (const key of allowed) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  env.PATH ??= "";
  env.NODE_PATH ??= "";
  env.NODE_ENV ??= "production";
  env.TZ ??= "UTC";
  return env;
}

interface TrackedCall {
  onAbort?: (reason: unknown) => void;
  detach: () => void;
}

interface IdleSchedule {
  idleMs: number;
  onEvict: () => void;
}

interface PluginAdmissionState {
  calls: Map<string, TrackedCall>;
  leases: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  schedule: IdleSchedule | null;
}

export interface PluginWorkerAdmissionController {
  /** Run `fn` after every previously queued operation for the plugin settles (strict FIFO). */
  runInSerialLane<T>(pluginId: string, fn: () => Promise<T>): Promise<T>;
  /** Pin the worker (pauses idle eviction) until the returned idempotent release is called. */
  retainWorkerLease(pluginId: string, reason: string): WorkerLeaseRelease;
  beginCall(pluginId: string, callId: string, signal?: AbortSignal, onAbort?: (reason: unknown) => void): void;
  endCall(pluginId: string, callId: string): void;
  /** Drop an in-flight call and fire its abort handler (disconnect/cancel). */
  abandonCall(pluginId: string, callId: string): void;
  /** Track `run` as an in-flight call with a generated call id. */
  withCall<T>(pluginId: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Record the eviction policy (no-op when `idleMs` is unset); the timer only runs while idle. */
  scheduleIdleEviction(pluginId: string, idleMs: number | undefined, onEvict: () => void): void;
  /** Cancel the timer and forget the eviction policy. */
  clearIdleEviction(pluginId: string): void;
  activeCalls(pluginId: string): number;
  activeLeases(pluginId: string): number;
  /** Lease reasons are diagnostic only. */
  leaseReasons(pluginId: string): string[];
}

export function createPluginWorkerAdmissionController(): PluginWorkerAdmissionController {
  const states = new Map<string, PluginAdmissionState>();
  const lanes = new Map<string, Promise<unknown>>();
  const reasons = new Map<string, Map<symbol, string>>();
  let nextCallId = 0;

  function stateFor(pluginId: string): PluginAdmissionState {
    let state = states.get(pluginId);
    if (!state) {
      state = { calls: new Map(), leases: 0, idleTimer: null, schedule: null };
      states.set(pluginId, state);
    }
    return state;
  }

  function cancelTimer(state: PluginAdmissionState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }

  function refresh(pluginId: string): void {
    const state = stateFor(pluginId);
    cancelTimer(state);
    const busy = state.calls.size > 0 || state.leases > 0;
    if (busy || !state.schedule) {
      if (!busy && !state.schedule) states.delete(pluginId);
      return;
    }
    const { idleMs, onEvict } = state.schedule;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      state.schedule = null;
      if (state.calls.size > 0 || state.leases > 0) return;
      states.delete(pluginId);
      onEvict();
    }, idleMs);
    state.idleTimer.unref?.();
  }

  function finishCall(pluginId: string, callId: string, abort: boolean, reason?: unknown): void {
    const call = states.get(pluginId)?.calls.get(callId);
    if (!call) return;
    states.get(pluginId)?.calls.delete(callId);
    call.detach();
    if (abort) call.onAbort?.(reason);
    refresh(pluginId);
  }

  const controller: PluginWorkerAdmissionController = {
    runInSerialLane(pluginId, fn) {
      const previous = lanes.get(pluginId) ?? Promise.resolve();
      const run = previous.then(fn, fn);
      const tail = run.catch(() => undefined);
      lanes.set(pluginId, tail);
      void tail.then(() => {
        if (lanes.get(pluginId) === tail) lanes.delete(pluginId);
      });
      return run;
    },

    retainWorkerLease(pluginId, reason) {
      const state = stateFor(pluginId);
      const token = Symbol(reason);
      let held = reasons.get(pluginId);
      if (!held) reasons.set(pluginId, (held = new Map()));
      held.set(token, reason);
      state.leases += 1;
      cancelTimer(state);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = stateFor(pluginId);
        current.leases = Math.max(0, current.leases - 1);
        reasons.get(pluginId)?.delete(token);
        if (reasons.get(pluginId)?.size === 0) reasons.delete(pluginId);
        refresh(pluginId);
      };
    },

    beginCall(pluginId, callId, signal, onAbort) {
      const state = stateFor(pluginId);
      if (state.calls.has(callId)) throw new Error(`Call "${callId}" is already tracked for plugin "${pluginId}"`);
      const listener = () => finishCall(pluginId, callId, true, signal?.reason);
      state.calls.set(callId, { onAbort, detach: () => signal?.removeEventListener("abort", listener) });
      cancelTimer(state);
      if (!signal) return;
      if (signal.aborted) finishCall(pluginId, callId, true, signal.reason);
      else signal.addEventListener("abort", listener, { once: true });
    },

    endCall(pluginId, callId) {
      finishCall(pluginId, callId, false);
    },

    abandonCall(pluginId, callId) {
      finishCall(pluginId, callId, true, new Error(`Call "${callId}" abandoned for plugin "${pluginId}"`));
    },

    async withCall(pluginId, run, signal) {
      const callId = `call-${(nextCallId += 1)}`;
      controller.beginCall(pluginId, callId, signal);
      try {
        return await run();
      } finally {
        controller.endCall(pluginId, callId);
      }
    },

    scheduleIdleEviction(pluginId, idleMs, onEvict) {
      if (!idleMs || idleMs <= 0) return;
      stateFor(pluginId).schedule = { idleMs, onEvict };
      refresh(pluginId);
    },

    clearIdleEviction(pluginId) {
      const state = states.get(pluginId);
      if (!state) return;
      state.schedule = null;
      refresh(pluginId);
    },

    activeCalls: (pluginId) => states.get(pluginId)?.calls.size ?? 0,
    activeLeases: (pluginId) => states.get(pluginId)?.leases ?? 0,
    leaseReasons: (pluginId) => [...(reasons.get(pluginId)?.values() ?? [])],
  };

  return controller;
}
