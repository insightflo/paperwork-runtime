import { parseHeartbeatPolicy } from "./heartbeat-concurrency-limit.js";
import {
  classifyProviderFailure,
  computeProviderBackoffMs,
  shouldTripProviderCircuit,
  type ProviderErrorClass,
} from "./heartbeat-provider-backoff.js";
import { resolveOverloadFailureHandling } from "./heartbeat-overload-backoff.js";
import { evaluateProviderPacing, type ProviderPacingDecision } from "./heartbeat-provider-pacing.js";

export const PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV = "PAPERWORK_PROVIDER_MAX_INFLIGHT";
const RATE_LIMIT_WINDOW_MS = 2 * 60_000;
const MAX_RATE_LIMIT_EVENTS = 64;
const MAX_RETRY_AFTER_COOLDOWN_MS = 60_000;
const MAX_FLEET_INFLIGHT_CAP = 100;
const PERMANENT_AUTH_ERROR_CODES = new Set([
  "claude_auth_required",
  "codex_auth_required",
  "auth_failed",
  "provider_auth_required",
  "unauthorized",
]);

/** Per-provider-key live backoff snapshot derived from `heartbeat-provider-backoff`. */
export interface ProviderBackoffSnapshot {
  consecutiveFailures: number;
  errorClass: ProviderErrorClass;
  backoffMs: number;
  circuitOpen: boolean;
  updatedAtMs: number;
}

export type ProviderPacingKey = { adapterType?: string | null; provider?: string | null; model?: string | null };
export type ProviderPacingTarget = { agentId: string; configuredSlots: number; key: ProviderPacingKey };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const normalizePart = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const finitePositive = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

export function providerPacingKeyToString(key: ProviderPacingKey): string {
  return JSON.stringify([normalizePart(key.adapterType), normalizePart(key.provider), normalizePart(key.model)]);
}

export function resolveProviderMaxInflight(
  envRaw: string | undefined = process.env[PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV],
): number | null {
  if (envRaw === undefined || envRaw.trim() === "") return null;
  const parsed = Number(envRaw.trim());
  if (!Number.isFinite(parsed)) return null;
  const floored = Math.floor(parsed);
  return floored >= 1 ? Math.min(MAX_FLEET_INFLIGHT_CAP, floored) : null;
}

export function resolveProviderPacingTarget(
  run: { agentId: string; contextSnapshot?: unknown },
  agent: Parameters<typeof parseHeartbeatPolicy>[0] | null | undefined,
): ProviderPacingTarget {
  const ctx = isRecord(run.contextSnapshot) ? run.contextSnapshot : {};
  const cfg = agent && isRecord(agent.adapterConfig) ? agent.adapterConfig : {};
  return {
    agentId: run.agentId,
    configuredSlots: agent ? parseHeartbeatPolicy(agent).maxConcurrentRuns : 1,
    key: {
      adapterType: normalizePart(ctx.fallbackAdapterType) ?? normalizePart(agent?.adapterType),
      provider: normalizePart(ctx.fallbackProvider) ?? normalizePart(cfg.provider),
      model: normalizePart(ctx.fallbackModel) ?? normalizePart(cfg.model),
    },
  };
}

export function createProviderPacingTracker() {
  const rateLimitEvents = new Map<string, number[]>();
  const cooldownUntilByKey = new Map<string, number>();
  const backoffStateByKey = new Map<string, ProviderBackoffSnapshot>();
  const inFlightRuns = new Map<string, { providerKey: string; agentId: string }>();

  function pruneKey(providerKey: string, nowMs: number): number[] {
    const cooldown = cooldownUntilByKey.get(providerKey);
    if (cooldown !== undefined && cooldown <= nowMs) cooldownUntilByKey.delete(providerKey);
    const existing = rateLimitEvents.get(providerKey);
    if (!existing) return [];
    const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
    const pruned = existing.filter((ts) => ts > cutoff);
    if (pruned.length === 0) rateLimitEvents.delete(providerKey);
    else if (pruned.length !== existing.length) rateLimitEvents.set(providerKey, pruned);
    return pruned;
  }

  function countInFlight(providerKey: string, agentId?: string): number {
    let count = 0;
    for (const entry of inFlightRuns.values()) {
      if (entry.providerKey === providerKey && (agentId === undefined || entry.agentId === agentId)) count += 1;
    }
    return count;
  }

  return {
    evaluate(target: ProviderPacingTarget, nowMs = Date.now()): ProviderPacingDecision {
      const providerKey = providerPacingKeyToString(target.key);
      const events = pruneKey(providerKey, nowMs);
      const cooldownUntilMs = cooldownUntilByKey.get(providerKey) ?? null;
      const agentDecision = evaluateProviderPacing({
        provider: providerKey,
        configuredSlots: target.configuredSlots,
        inFlightProviderRuns: countInFlight(providerKey, target.agentId),
        recentRateLimitCount: events.length,
        cooldownUntilMs,
        nowMs,
      });
      if (!agentDecision.canDispatchNow) return agentDecision;
      const fleetCap = resolveProviderMaxInflight();
      if (fleetCap === null) return agentDecision;
      const fleetDecision = evaluateProviderPacing({
        provider: providerKey,
        configuredSlots: fleetCap,
        inFlightProviderRuns: countInFlight(providerKey),
        recentRateLimitCount: events.length,
        cooldownUntilMs,
        nowMs,
      });
      return fleetDecision.canDispatchNow ? agentDecision : fleetDecision;
    },

    canClaimRun(target: ProviderPacingTarget, nowMs = Date.now()): boolean { return this.evaluate(target, nowMs).canDispatchNow; },
    acquire(runId: string, key: ProviderPacingKey, agentId: string): void { inFlightRuns.set(runId, { providerKey: providerPacingKeyToString(key), agentId }); },
    release(runId: string): void { inFlightRuns.delete(runId); },
    recordSuccess(key: ProviderPacingKey): void {
      const providerKey = providerPacingKeyToString(key);
      cooldownUntilByKey.delete(providerKey);
      backoffStateByKey.delete(providerKey);
    },

    recordAdapterFailure(
      key: ProviderPacingKey,
      result: { errorCode?: string | null; errorMessage?: string | null; errorMeta?: Record<string, unknown> | null; exitCode?: number | null },
      nowMs = Date.now(),
    ): void {
      // HARNESS-S1b: classify and record the per-key backoff snapshot BEFORE the overload
      // early-return below — 502/504/ECONNRESET/ETIMEDOUT are not overload signals, so their
      // state must update first or they would be skipped entirely.
      const providerKey = providerPacingKeyToString(key);
      const errorClass: ProviderErrorClass = result.errorCode != null && PERMANENT_AUTH_ERROR_CODES.has(result.errorCode)
        ? "auth_fatal"
        : classifyProviderFailure({
            errorMessage: result.errorMessage ?? result.errorCode ?? null,
            stderr: typeof result.errorMeta?.stderr === "string" ? result.errorMeta.stderr : null,
            exitCode: result.exitCode ?? null,
          });
      const retrySec = finitePositive(result.errorMeta?.retryAfterSec);
      const prior = backoffStateByKey.get(providerKey);
      const stale = prior !== undefined && nowMs - prior.updatedAtMs > RATE_LIMIT_WINDOW_MS;
      const consecutiveFailures = prior === undefined || prior.errorClass === "unknown" || stale
        ? 1
        : prior.consecutiveFailures + 1;
      const backoff = computeProviderBackoffMs({ errorClass, consecutiveFailures, retryAfterSec: retrySec });
      backoffStateByKey.set(providerKey, {
        consecutiveFailures,
        errorClass,
        backoffMs: backoff.delayMs,
        circuitOpen: shouldTripProviderCircuit({ consecutiveFailures, errorClass }),
        updatedAtMs: nowMs,
      });
      // Only network_transient failures add a dispatch cooldown on this new path (they were
      // previously unhandled); rate_limit/overloaded keep the AIMD + explicit retryAfter path
      // below so bare 429/503 never gain a hard cooldown.
      if (errorClass === "network_transient" && backoff.retryable && backoff.delayMs > 0) {
        const cooldownMs = Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, backoff.delayMs);
        cooldownUntilByKey.set(providerKey, Math.max(cooldownUntilByKey.get(providerKey) ?? 0, nowMs + cooldownMs));
      }
      const handling = resolveOverloadFailureHandling({
        errorText: result.errorMessage,
        errorCode: result.errorCode,
        errorMeta: result.errorMeta,
      });
      if (!handling.isOverload) return;
      const events = pruneKey(providerKey, nowMs);
      events.push(nowMs);
      if (events.length > MAX_RATE_LIMIT_EVENTS) events.splice(0, events.length - MAX_RATE_LIMIT_EVENTS);
      rateLimitEvents.set(providerKey, events);
      const explicitRetryMs = finitePositive(result.errorMeta?.retryAfterMs) ?? (retrySec !== null ? retrySec * 1000 : null);
      if (explicitRetryMs !== null) {
        const nextUntil = nowMs + Math.min(MAX_RETRY_AFTER_COOLDOWN_MS, explicitRetryMs);
        cooldownUntilByKey.set(providerKey, Math.max(cooldownUntilByKey.get(providerKey) ?? 0, nextUntil));
      }
    },

    inFlightCount(key?: ProviderPacingKey): number { return key ? countInFlight(providerPacingKeyToString(key)) : inFlightRuns.size; },
    getProviderBackoffState(key: ProviderPacingKey, nowMs = Date.now()): ProviderBackoffSnapshot | null {
      const snapshot = backoffStateByKey.get(providerPacingKeyToString(key));
      if (snapshot === undefined) return null;
      return nowMs - snapshot.updatedAtMs > RATE_LIMIT_WINDOW_MS ? null : snapshot;
    },
    clear(): void { rateLimitEvents.clear(); cooldownUntilByKey.clear(); inFlightRuns.clear(); backoffStateByKey.clear(); },
  };
}

export const globalProviderPacingTracker = createProviderPacingTracker();
