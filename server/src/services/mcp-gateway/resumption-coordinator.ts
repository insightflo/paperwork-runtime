// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/interact.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
/**
 * Relay | park | resend coordinator for gateway tool calls.
 *
 * Purpose
 * - Deduplicate in-flight tool calls per `callerId + requestDigest` so a reconnecting
 *   client parks on the live call instead of executing the upstream tool twice.
 * - Serve a completed response again (`resend`) from a TTL-bounded cache when the
 *   client presents the sealed state token handed out with the first response.
 *
 * Control-plane caution
 * - `relay` only registers intent; the executor's own promise settles the entry.
 * - Every bound is enforced (in-flight, waiters per call, completed cache); excess
 *   requests fail closed or fall back to a fresh relay, never to unbounded growth.
 */
import { randomUUID } from "node:crypto";
import { requestDigest, type GatewayState, type RequestStateCodec } from "./request-state.js";

export type BeginVerdict = "relay" | "park" | "resend";

export type RequestStateErrorCode =
  | "request_state_invalid"
  | "park_expired"
  | "duplicate_inflight"
  | "too_many_inflight";

export class RequestStateError extends Error {
  constructor(readonly code: RequestStateErrorCode) {
    super(code);
    this.name = "RequestStateError";
  }
}

export interface ResendOutcome {
  readonly kind: "resend";
  seal(): string;
  readonly result: unknown;
}

export type BeginOutcome =
  | { readonly kind: "relay"; seal(): string }
  | ResendOutcome
  | {
      readonly kind: "park";
      seal(): string;
      /** Settles with the live call's `resend` outcome, or null when it failed or was cancelled. */
      wait(signal?: AbortSignal): Promise<ResendOutcome | null>;
    };

export type ToolExecutor = (signal: AbortSignal) => Promise<unknown>;

export interface ResumptionCoordinatorOptions {
  codec: RequestStateCodec;
  /** How long a park/resend token stays openable. */
  parkTtlMs?: number;
  /** How long a completed result stays eligible for resend. */
  resendTtlMs?: number;
  maxInflight?: number;
  maxCompleted?: number;
  maxWaitersPerCall?: number;
  /** In-flight entries older than this are aborted (the executor's own timeout normally wins). */
  inflightTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

type Settled = { kind: "resend"; result: unknown };
type Waiter = (outcome: Settled | null) => void;

interface InflightEntry {
  id: string;
  caller: string;
  key: string;
  startedAt: number;
  controller: AbortController;
  waiters: Set<Waiter>;
}

export interface CoordinatorCounts {
  inflight: number;
  completed: number;
  parked: number;
}

const keyOf = (caller: string, digest: string): string => `${caller}:${digest}`;

export class ResumptionCoordinator {
  private readonly inflight = new Map<string, InflightEntry>();
  private readonly completed = new Map<string, { result: unknown; expires: number }>();
  private readonly timer: NodeJS.Timeout | undefined;
  private readonly opts: Required<Omit<ResumptionCoordinatorOptions, "codec">> & { codec: RequestStateCodec };

  constructor(options: ResumptionCoordinatorOptions) {
    const parkTtlMs = options.parkTtlMs ?? 10 * 60_000;
    this.opts = {
      codec: options.codec,
      parkTtlMs,
      resendTtlMs: options.resendTtlMs ?? 10 * 60_000,
      maxInflight: options.maxInflight ?? 256,
      maxCompleted: options.maxCompleted ?? 1024,
      maxWaitersPerCall: options.maxWaitersPerCall ?? 8,
      inflightTtlMs: options.inflightTtlMs ?? parkTtlMs,
      sweepIntervalMs: options.sweepIntervalMs ?? 30_000,
      now: options.now ?? Date.now,
    };
    this.timer = this.opts.sweepIntervalMs > 0 ? setInterval(() => this.sweep(), this.opts.sweepIntervalMs) : undefined;
    this.timer?.unref?.();
  }

  get counts(): CoordinatorCounts {
    let parked = 0;
    for (const entry of this.inflight.values()) parked += entry.waiters.size;
    return { inflight: this.inflight.size, completed: this.completed.size, parked };
  }

  /** Decides how a (possibly re-delivered) request proceeds. Throws `RequestStateError` on an unusable token. */
  begin(caller: string, method: string, params: unknown, sealed?: string): BeginOutcome {
    const digest = requestDigest(method, params);
    const key = keyOf(caller, digest);
    const now = this.opts.now;
    const seal = (): string =>
      this.opts.codec.seal({ caller, digest, ttlMs: this.opts.parkTtlMs, state: { kind: "resend" } });
    const resend = (result: unknown): BeginOutcome => ({ kind: "resend", seal, result });
    this.sweep();

    if (sealed !== undefined) {
      const state: GatewayState | null = this.opts.codec.open({ sealed, caller, digest });
      if (state === null) throw new RequestStateError("request_state_invalid");
      if (state.kind === "park") {
        const live = this.inflight.get(key);
        if (!live || live.id !== state.id) throw new RequestStateError("park_expired");
        return this.park(live, seal);
      }
      const hit = this.completed.get(key);
      return hit && hit.expires > now() ? resend(hit.result) : { kind: "relay", seal };
    }

    const live = this.inflight.get(key);
    if (live) return this.park(live, seal);
    return { kind: "relay", seal };
  }

  /** Runs `executor` as the single in-flight call for this caller + request; caches the result for resend on success. */
  relay(caller: string, method: string, params: unknown, executor: ToolExecutor): Promise<unknown> {
    const key = keyOf(caller, requestDigest(method, params));
    if (this.inflight.has(key)) return Promise.reject(new RequestStateError("duplicate_inflight"));
    if (this.inflight.size >= this.opts.maxInflight) return Promise.reject(new RequestStateError("too_many_inflight"));
    const entry: InflightEntry = {
      id: randomUUID(), caller, key, startedAt: this.opts.now(),
      controller: new AbortController(), waiters: new Set(),
    };
    this.inflight.set(key, entry);
    return Promise.resolve()
      .then(() => executor(entry.controller.signal))
      .then(
        (result) => {
          this.inflight.delete(key);
          this.completed.set(key, { result, expires: this.opts.now() + this.opts.resendTtlMs });
          this.trimCompleted();
          this.settle(entry, { kind: "resend", result });
          return result;
        },
        (error: unknown) => {
          this.inflight.delete(key);
          this.settle(entry, null);
          throw error;
        },
      );
  }

  /** Aborts the in-flight call for this exact request (explicit cancel). */
  cancel(caller: string, method: string, params: unknown): boolean {
    const entry = this.inflight.get(keyOf(caller, requestDigest(method, params)));
    if (!entry) return false;
    entry.controller.abort(new Error("mcp_gateway_call_cancelled"));
    return true;
  }

  /** On disconnect: releases parked waiters; with `cancelInflight` also aborts that caller's live calls. */
  abort(caller: string, cancelInflight = false): number {
    let released = 0;
    for (const [key, entry] of this.inflight) {
      if (entry.caller !== caller) continue;
      released += entry.waiters.size;
      this.settle(entry, null);
      if (cancelInflight) {
        entry.controller.abort(new Error("mcp_gateway_call_aborted"));
        this.inflight.delete(key);
      }
    }
    return released;
  }

  /** Drops expired resend results and aborts in-flight entries older than `inflightTtlMs`. */
  sweep(): void {
    const now = this.opts.now();
    for (const [key, hit] of this.completed) if (hit.expires <= now) this.completed.delete(key);
    for (const [key, entry] of this.inflight) {
      if (now - entry.startedAt > this.opts.inflightTtlMs) {
        entry.controller.abort(new Error("mcp_gateway_call_expired"));
        this.settle(entry, null);
        this.inflight.delete(key);
      }
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    for (const entry of [...this.inflight.values()]) {
      entry.controller.abort(new Error("mcp_gateway_shutdown"));
      this.settle(entry, null);
    }
    this.inflight.clear();
    this.completed.clear();
  }

  private park(entry: InflightEntry, seal: () => string): BeginOutcome {
    if (entry.waiters.size >= this.opts.maxWaitersPerCall) return { kind: "relay", seal };
    return {
      kind: "park",
      seal,
      wait: (signal) => new Promise<ResendOutcome | null>((resolve) => {
        const done = (outcome: Settled | null): void => {
          signal?.removeEventListener("abort", onAbort);
          resolve(outcome ? { kind: "resend", seal, result: outcome.result } : null);
        };
        const onAbort = (): void => {
          entry.waiters.delete(done);
          resolve(null);
        };
        entry.waiters.add(done);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    };
  }

  /** Delivers `outcome` to every parked waiter and detaches them from the entry. */
  private settle(entry: InflightEntry, outcome: Settled | null): void {
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const waiter of waiters) waiter(outcome);
  }

  private trimCompleted(): void {
    while (this.completed.size > this.opts.maxCompleted) {
      const oldest = this.completed.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }
}
