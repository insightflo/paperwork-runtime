import { parseHeartbeatPolicy } from "./heartbeat-concurrency-limit.js";
import {
  classifyProviderFailure,
  computeProviderBackoffMs,
  shouldTripProviderCircuit,
  type ProviderErrorClass,
} from "./heartbeat-provider-backoff.js";
import { parseProviderRateLimitResetAtMs, resolveOverloadFailureHandling } from "./heartbeat-overload-backoff.js";
import { evaluateProviderPacing, type ProviderPacingDecision } from "./heartbeat-provider-pacing.js";

export const PAPERWORK_PROVIDER_MAX_INFLIGHT_ENV = "PAPERWORK_PROVIDER_MAX_INFLIGHT";
const RATE_LIMIT_WINDOW_MS = 2 * 60_000;
const MAX_RATE_LIMIT_EVENTS = 64;
const MAX_RETRY_AFTER_COOLDOWN_MS = 60_000;
const MAX_FLEET_INFLIGHT_CAP = 100;
const PERMANENT_AUTH_ERROR_CODES = new Set(["claude_auth_required", "codex_auth_required", "auth_failed", "provider_auth_required", "unauthorized"]);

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
export type ProviderQuotaCircuitKey = ProviderPacingKey | string;
export type ProviderQuotaCircuitSnapshot = { providerKey: string; resetAtMs: number; retryAfterMs: number; reason: string | null };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const normalizePart = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const finitePositive = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

export function providerPacingKeyToString(key: ProviderPacingKey): string {
  return JSON.stringify([normalizePart(key.adapterType), normalizePart(key.provider), normalizePart(key.model)]);
}

const quotaCircuitKeyString = (key: ProviderQuotaCircuitKey): string =>
  typeof key === "string" ? key.trim() : providerPacingKeyToString(key);

type AdapterFailureResult = { errorCode?: string | null; errorMessage?: string | null; errorMeta?: Record<string, unknown> | null; exitCode?: number | null; resultJson?: Record<string, unknown> | null };
const stringValues = (source: Record<string, unknown> | null | undefined, keys: readonly string[]): string[] =>
  keys.map((key) => source?.[key]).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
const boundedJsonText = (value: unknown): string | null => {
  if (!isRecord(value)) return null;
  try { return JSON.stringify(value).slice(0, 4_000); } catch { return null; }
};
const adapterFailureText = (result: AdapterFailureResult): string => [
  result.errorMessage,
  ...stringValues(result.errorMeta, ["stderr", "stdout", "message", "body"]),
  ...stringValues(result.resultJson, ["stderr", "stdout", "error", "message", "body"]),
  boundedJsonText(result.resultJson),
].filter((value): value is string => Boolean(value)).join("\n");
const pacingKeyParts = (providerKey: string): Array<string | null> | null => {
  try {
    const parsed = JSON.parse(providerKey) as unknown;
    return Array.isArray(parsed) ? parsed.slice(0, 3).map(normalizePart) : null;
  } catch { return null; }
};
const quotaKeyPrefixMatches = (candidateKey: string, queryKey: string): boolean => {
  const candidate = pacingKeyParts(candidateKey); const query = pacingKeyParts(queryKey);
  if (!candidate || !query) return false;
  const [candidateAdapter, candidateProvider, candidateModel] = candidate;
  const [queryAdapter, queryProvider, queryModel] = query;
  const mismatch = (queryAdapter && candidateAdapter !== queryAdapter)
    || (queryProvider && candidateProvider !== queryProvider)
    || (queryModel && candidateModel !== queryModel);
  const sameProviderModel = Boolean(queryProvider && queryModel && candidateProvider === queryProvider && candidateModel === queryModel);
  return sameProviderModel || (!mismatch && Boolean(queryProvider || (queryAdapter && queryModel)));
};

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

/** [rework r5] 완료 시점 outcome pacing 키: 상속 폴백 필드 + 유효 폴백 run 아님 → 실제 실행 키(gateKey), 그 외엔 오늘의 pacingKey. */
export function resolveProviderOutcomePacingKey(input: { context: Record<string, unknown>; fallbackRetryRun: boolean; executedTargetKey: ProviderPacingKey; pacingKey: ProviderPacingKey }): ProviderPacingKey {
  const inheritedFallbackTarget = normalizePart(input.context.fallbackAdapterType) ?? normalizePart(input.context.fallbackProvider) ?? normalizePart(input.context.fallbackModel);
  return inheritedFallbackTarget !== null && !input.fallbackRetryRun ? input.executedTargetKey : input.pacingKey;
}

export function createProviderPacingTracker() {
  const rateLimitEvents = new Map<string, number[]>();
  const cooldownUntilByKey = new Map<string, number>();
  const backoffStateByKey = new Map<string, ProviderBackoffSnapshot>();
  const quotaCircuitByKey = new Map<string, { resetAtMs: number; reason: string | null; trippedAtMs: number }>();
  const inFlightRuns = new Map<string, { providerKey: string; agentId: string }>();

  function tripQuotaCircuit(providerKey: string, resetAtMs: number, reason?: string | null): void {
    if (!Number.isFinite(resetAtMs) || resetAtMs <= 0) return;
    const existing = quotaCircuitByKey.get(providerKey);
    if (existing && existing.resetAtMs > resetAtMs) return;
    quotaCircuitByKey.set(providerKey, { resetAtMs, reason: reason ?? null, trippedAtMs: Date.now() });
  }

  function readQuotaCircuit(providerKey: string, nowMs: number): ProviderQuotaCircuitSnapshot | null {
    const circuit = quotaCircuitByKey.get(providerKey);
    if (!circuit) return null;
    if (circuit.resetAtMs <= nowMs) {
      quotaCircuitByKey.delete(providerKey);
      return null;
    }
    return { providerKey, resetAtMs: circuit.resetAtMs, retryAfterMs: circuit.resetAtMs - nowMs, reason: circuit.reason };
  }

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
      const quotaCircuit = readQuotaCircuit(providerKey, nowMs);
      if (quotaCircuit) {
        return {
          provider: providerKey,
          effectiveSlots: 0,
          canDispatchNow: false,
          reason: "cooldown_active",
          retryAfterMs: quotaCircuit.retryAfterMs,
        };
      }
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
      quotaCircuitByKey.delete(providerKey);
    },

    tripQuotaCircuitUntil(key: ProviderQuotaCircuitKey, resetAtMs: number, reason?: string | null): void {
      tripQuotaCircuit(quotaCircuitKeyString(key), resetAtMs, reason);
    },

    getQuotaCircuit(key: ProviderQuotaCircuitKey, nowMs = Date.now()): ProviderQuotaCircuitSnapshot | null {
      const queryKey = quotaCircuitKeyString(key);
      const exact = readQuotaCircuit(queryKey, nowMs);
      if (exact) return exact;
      for (const providerKey of [...quotaCircuitByKey.keys()]) {
        if (!quotaKeyPrefixMatches(providerKey, queryKey)) continue;
        const circuit = readQuotaCircuit(providerKey, nowMs);
        if (circuit) return circuit;
      }
      return null;
    },

    /** Operator override: clears the quota circuit and any short retry-after cooldown so dispatch can resume immediately. */
    clearProviderCircuit(key: ProviderQuotaCircuitKey): void {
      const providerKey = quotaCircuitKeyString(key);
      quotaCircuitByKey.delete(providerKey);
      cooldownUntilByKey.delete(providerKey);
    },

    findQuotaCircuitForError(errorText: string | null | undefined, nowMs = Date.now()): ProviderQuotaCircuitSnapshot | null {
      const resetAtMs = parseProviderRateLimitResetAtMs(errorText, nowMs);
      if (resetAtMs === null) return null;
      for (const providerKey of [...quotaCircuitByKey.keys()]) {
        const circuit = readQuotaCircuit(providerKey, nowMs);
        if (circuit && Math.abs(circuit.resetAtMs - resetAtMs) < 1_000) return circuit;
      }
      return null;
    },

    recordAdapterFailure(
      key: ProviderPacingKey,
      result: AdapterFailureResult,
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
      const resetAtMs = parseProviderRateLimitResetAtMs(adapterFailureText(result), nowMs);
      if (resetAtMs !== null) {
        tripQuotaCircuit(providerKey, resetAtMs, result.errorCode ?? "provider_rate_limited");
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
    clear(): void { rateLimitEvents.clear(); cooldownUntilByKey.clear(); inFlightRuns.clear(); backoffStateByKey.clear(); quotaCircuitByKey.clear(); },
  };
}

export const globalProviderPacingTracker = createProviderPacingTracker();
