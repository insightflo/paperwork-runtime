// [usage-limit-gate] 어댑터/프로바이더/모델 단위 사용량 제한·실패 홀드 게이트.
// Paperwork의 deterministic in-memory 사용량 제한·실패 홀드 게이트다.
// - 키는 정규화된 (adapterType, provider, model) 튜플이다(trim, 빈 값 → null).
// - 홀드는 절대 만료 시각(ms) 하나로 관리하고, 더 긴 기존 홀드를 짧게 줄이지 않는다.
//   활성 unavailable 홀드는 limit/failed 기록으로도 대체(재분류·연장)되지 않는다.
// - 조회(isBlocked/getSnapshot) 시 만료된 항목을 즉시 정리한다.
// [rework r2] 만료 unavailable tombstone 이 limit/failed 기록으로 대체되어도 "정확히 한 run 만
//   재입장" 보장은 recordSuccess 까지 살린다(대체 후 모든 run 이 open 으로 풀리는 회귀 방지).
// 실행기(heartbeat) 밖 상태를 전혀 공유하지 않으므로 테스트 격리는 clear() 로 한다.

export const DEFAULT_PROVIDER_FAILURE_HOLD_MS = 10 * 60_000; // 10분
export const DEFAULT_QUOTA_RESET_GRACE_MS = 30_000; // 30초
export const DEFAULT_QUOTA_FALLBACK_HOLD_MS = 15 * 60_000; // resetsAt 을 모를 때의 기본 홀드 15분
export const PROVIDER_UNAVAILABLE_KIND = "unavailable" as const;
export const DEFAULT_PROVIDER_PROBE_LEASE_MS = 15 * 60_000; // 만료 후 1회 프로브의 리스 상한

export type UsageLimitKey = {
  adapterType?: string | null;
  provider?: string | null;
  model?: string | null;
};

export type UsageLimitBlockStatus = {
  blocked: boolean;
  kind: "ready" | "limit" | "failed" | "unavailable";
  resetsAtMs: number | null;
  reason?: string;
};

export type ProviderUnavailableStatus = {
  unavailable: boolean;
  reason: string | null;
  resetsAtMs: number | null;
};

export type ProviderProbeClaim = "open" | "admitted" | "wait" | "blocked";

export type UsageLimitEntrySnapshot = {
  adapterType: string | null;
  provider: string | null;
  model: string | null;
  kind: "limit" | "failed";
  resetsAtMs: number;
  reason: string | null;
};

export type UsageLimitGateSnapshot = {
  limitedModels: UsageLimitEntrySnapshot[];
  failedModels: UsageLimitEntrySnapshot[];
};

type UsageLimitEntry = {
  kind: "limit" | "failed" | "unavailable";
  holdUntilMs: number;
  reason: string | null;
  adapterType: string | null;
  provider: string | null;
  model: string | null;
};

// [provider-unavailable] 만료된 unavailable 항목은 즉시 지우지 않고 tombstone 으로 남겨
// claimProviderProbe 가 "정확히 한 run 만 재입장" 판정에 쓰게 한다. tombstone 은 두 곳에 있다:
//   (a) entries 의 만료된 unavailable 항목 자체, (b) limit/failed 기록이 그 항목을 대체한 뒤에도
//   남는 unavailableTombstones 집합. 둘 다 recordSuccess 로만 정리된다(키 수는 (adapter, provider,
//   model) 조합 수로 유계). [rework r2] (b) 가 없으면 ordinary 실패 기록이 보장을 지운다.
type ProviderProbeLease = { runId: string; leaseUntilMs: number };

function normalizePart(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function usageLimitKeyToString(key: UsageLimitKey): string {
  return JSON.stringify([
    normalizePart(key.adapterType),
    normalizePart(key.provider),
    normalizePart(key.model),
  ]);
}

function keyPartsFrom(keyString: string): { adapterType: string | null; provider: string | null; model: string | null } {
  const [adapterType, provider, model] = JSON.parse(keyString) as [string | null, string | null, string | null];
  return { adapterType, provider, model };
}

function finiteMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function createUsageLimitGate() {
  const entries = new Map<string, UsageLimitEntry>();
  const probeLeases = new Map<string, ProviderProbeLease>();
  const unavailableTombstones = new Set<string>();

  function pruneExpired(nowMs: number): void {
    for (const [keyString, entry] of entries) {
      if (entry.kind === "unavailable") continue; // probe tombstone 은 별도 수명 규칙을 따른다.
      if (entry.holdUntilMs <= nowMs) entries.delete(keyString);
    }
  }

  /**
   * 기록한다. neverShorten 이 true 면 기존 홀드가 더 길 때 기존 항목을 유지한다(절대 단축 금지).
   * [PROVIDER-OUTAGE-FAILOVER rework r1] 활성(만료 전) unavailable 항목은 limit/failed 기록으로
   * kind·종료시각을 바꾸지 않는다 — 동시 run 의 ordinary adapter_failed 가 계정 수준 장애 홀드를
   * 10분 failed 로 즉시 풀어버리는 회귀를 막는다. [rework r2] 만료 tombstone 은 오늘 동작대로
   * limit/failed 로 대체되되, 단일 프로브 보장은 unavailableTombstones 에 남아 recordSuccess 까지
   * 살아 있다 — 프로브 lease 는 entry 와 별도 수명이라 그대로 유지된다.
   */
  function hold(keyString: string, parts: { adapterType: string | null; provider: string | null; model: string | null }, kind: "limit" | "failed" | "unavailable", holdUntilMs: number, reason: string | null, neverShorten: boolean, nowMs: number): void {
    const existing = entries.get(keyString);
    if (existing) {
      if (kind !== PROVIDER_UNAVAILABLE_KIND && existing.kind === PROVIDER_UNAVAILABLE_KIND) {
        if (existing.holdUntilMs > nowMs) return; // 활성 unavailable 홀드는 대체하지 않는다.
        // 만료 tombstone 의 대체: ordinary 홀드는 적용하되 단일 프로브 보장을 남긴다.
        if (kind === "limit" || kind === "failed") unavailableTombstones.add(keyString);
      }
      if (neverShorten && existing.holdUntilMs > holdUntilMs) return;
    }
    entries.set(keyString, { kind, holdUntilMs, reason, ...parts });
  }

  function snapshotEntry(keyString: string, entry: UsageLimitEntry & { kind: "limit" | "failed" }): UsageLimitEntrySnapshot {
    const parts = keyPartsFrom(keyString);
    return {
      adapterType: parts.adapterType,
      provider: parts.provider,
      model: parts.model,
      kind: entry.kind,
      resetsAtMs: entry.holdUntilMs,
      reason: entry.reason,
    };
  }

  return {
    /** 쿼터 초과 기록. resetsAtMs 가 미래면 resetsAtMs + grace 까지, 아니면 now + 기본 홀드(15분)까지 유지한다. */
    recordQuotaLimit(key: UsageLimitKey, opts?: { resetsAtMs?: number | null; nowMs?: number; reason?: string }): void {
      const nowMs = opts?.nowMs ?? Date.now();
      const resetsAtMs = finiteMs(opts?.resetsAtMs);
      const holdUntilMs =
        resetsAtMs !== null && resetsAtMs > nowMs
          ? resetsAtMs + DEFAULT_QUOTA_RESET_GRACE_MS
          : nowMs + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
      const keyString = usageLimitKeyToString(key);
      hold(keyString, keyPartsFrom(keyString), "limit", holdUntilMs, opts?.reason ?? null, true, nowMs);
    },

    /** 프로바이더 실패 기록. now + (cooldownMs ?? 기본 10분)까지 유지한다. */
    recordProviderFailure(key: UsageLimitKey, opts?: { cooldownMs?: number; nowMs?: number; reason?: string }): void {
      const nowMs = opts?.nowMs ?? Date.now();
      const cooldownMs = finiteMs(opts?.cooldownMs);
      const holdUntilMs = nowMs + (cooldownMs !== null && cooldownMs > 0 ? cooldownMs : DEFAULT_PROVIDER_FAILURE_HOLD_MS);
      const keyString = usageLimitKeyToString(key);
      hold(keyString, keyPartsFrom(keyString), "failed", holdUntilMs, opts?.reason ?? null, false, nowMs);
    },

    /**
     * [provider-unavailable] 계정 수준 장애 홀드. resetsAtMs 가 미래면 resetsAtMs + grace 까지,
     * 아니면 now + 기본 홀드(15분)까지 유지하고 절대 짧아지지 않는다. 프로브 lease 도
     * 정리한다(프로브가 결론났다 — 새 홀드가 다시 막는다). kind 는 "unavailable" 이며
     * 스냅샷(limit/failed) 표면에는 노출하지 않는다(운영 표면은 기존 계약 유지).
     */
    recordProviderUnavailable(key: UsageLimitKey, opts?: { reason?: string | null; resetsAtMs?: number | null; nowMs?: number }): void {
      const nowMs = opts?.nowMs ?? Date.now();
      const resetsAtMs = finiteMs(opts?.resetsAtMs);
      const holdUntilMs =
        resetsAtMs !== null && resetsAtMs > nowMs
          ? resetsAtMs + DEFAULT_QUOTA_RESET_GRACE_MS
          : nowMs + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
      const keyString = usageLimitKeyToString(key);
      hold(keyString, keyPartsFrom(keyString), PROVIDER_UNAVAILABLE_KIND, holdUntilMs, opts?.reason ?? null, true, nowMs);
      probeLeases.delete(keyString);
    },

    /** [provider-unavailable] 이 키가 계정 수준 장애로 차단 중인지. 만료 tombstone 은 unavailable=false. */
    isProviderUnavailable(key: UsageLimitKey, nowMs?: number): ProviderUnavailableStatus {
      const entry = entries.get(usageLimitKeyToString(key));
      if (!entry || entry.kind !== PROVIDER_UNAVAILABLE_KIND) return { unavailable: false, reason: null, resetsAtMs: null };
      if (entry.holdUntilMs <= (nowMs ?? Date.now())) return { unavailable: false, reason: entry.reason, resetsAtMs: entry.holdUntilMs };
      return { unavailable: true, reason: entry.reason, resetsAtMs: entry.holdUntilMs };
    },

    /**
     * [provider-unavailable] 만료된 unavailable tombstone 에 대해 정확히 한 run 만 재입장시킨다.
     *   - 활성 홀드 → "blocked", 한 번도 차단된 적 없는 키 → "open"(lease 를 만들지 않는다).
     *   - 리스는 이 run 이 release 되거나(PROVIDER_UNAVAILABLE probe lease) 1 바운드 홀드 후 소멸한다.
     *   - 다른 run 의 라이브 리스 → "wait". 같은 run 의 재클레임 → "admitted".
     */
    claimProviderProbe(key: UsageLimitKey, runId: string, opts?: { nowMs?: number; leaseMs?: number }): ProviderProbeClaim {
      const nowMs = opts?.nowMs ?? Date.now();
      const keyString = usageLimitKeyToString(key);
      const lease = probeLeases.get(keyString);
      if (lease && lease.leaseUntilMs > nowMs) return lease.runId === runId ? "admitted" : "wait";
      const entry = entries.get(keyString);
      if (entry && entry.kind === PROVIDER_UNAVAILABLE_KIND && entry.holdUntilMs > nowMs) return "blocked";
      // [rework r2] tombstone 은 entries 의 만료 unavailable 항목 또는 대체된 unavailableTombstones
      //   둘 다에서 온다 — 어느 쪽이든 정확히 한 run 만 재입장시킨다(없으면 open).
      // [rework r3] ordinary limit/failed 가 tombstone 을 대체한 뒤 만료되어 pruneExpired(isBlocked/
      //   getSnapshot) 로 entry 자체가 지워져도 `!entry` 로 open 을 내면 안 된다 — 보장은
      //   recordSuccess 까지 entry 존재 여부와 무결하게 살아 있어야 한다.
      if ((!entry || entry.kind !== PROVIDER_UNAVAILABLE_KIND) && !unavailableTombstones.has(keyString)) return "open";
      probeLeases.set(keyString, {
        runId,
        leaseUntilMs: nowMs + (finiteMs(opts?.leaseMs) ?? DEFAULT_PROVIDER_PROBE_LEASE_MS),
      });
      return "admitted";
    },

    /**
     * [rework r4] claimProviderProbe 와 같은 답을 주는 읽기 전용 조회 — 리스를 만들거나 늘이거나
     *   지우지 않는다. inspect 경로(stale-queue sweep)가 클레임 중인 run 의 라이브 리스를 실수로
     *   지우는 것을 막는다(같은 run 이면 "admitted", 다른 run 이면 "wait").
     */
    peekProviderProbe(key: UsageLimitKey, runId: string, opts?: { nowMs?: number }): ProviderProbeClaim {
      const nowMs = opts?.nowMs ?? Date.now();
      const keyString = usageLimitKeyToString(key);
      const lease = probeLeases.get(keyString);
      if (lease && lease.leaseUntilMs > nowMs) return lease.runId === runId ? "admitted" : "wait";
      const entry = entries.get(keyString);
      if (entry && entry.kind === PROVIDER_UNAVAILABLE_KIND && entry.holdUntilMs > nowMs) return "blocked";
      if ((!entry || entry.kind !== PROVIDER_UNAVAILABLE_KIND) && !unavailableTombstones.has(keyString)) return "open";
      return "admitted";
    },

    /** [provider-unavailable] 이 run 이 잡은 프로브 리스를 모두 놓아준다(클레임 거부/비-성공 종결 시). */
    releaseProviderProbeForRun(runId: string): void {
      for (const [keyString, lease] of probeLeases) {
        if (lease.runId === runId) probeLeases.delete(keyString);
      }
    },

    /** 성공 시 이 키의 limit/failed/unavailable 항목, 프로브 리스, tombstone 보장을 즉시 모두 지운다. */
    recordSuccess(key: UsageLimitKey): void {
      const keyString = usageLimitKeyToString(key);
      entries.delete(keyString);
      probeLeases.delete(keyString);
      unavailableTombstones.delete(keyString);
    },

    /** 만료 항목을 정리한 뒤 이 키의 차단 상태를 반환한다. unavailable 홀드도 차단한다(만료 tombstone 제외). */
    isBlocked(key: UsageLimitKey, nowMs?: number): UsageLimitBlockStatus {
      const atMs = nowMs ?? Date.now();
      pruneExpired(atMs);
      const entry = entries.get(usageLimitKeyToString(key));
      if (!entry || (entry.kind === PROVIDER_UNAVAILABLE_KIND && entry.holdUntilMs <= atMs)) {
        return { blocked: false, kind: "ready", resetsAtMs: null };
      }
      return {
        blocked: true,
        kind: entry.kind,
        resetsAtMs: entry.holdUntilMs,
        ...(entry.reason !== null ? { reason: entry.reason } : {}),
      };
    },

    /** 만료 항목을 정리한 뒤 활성 limit/failed 항목 목록을 반환한다. */
    getSnapshot(nowMs?: number): UsageLimitGateSnapshot {
      const atMs = nowMs ?? Date.now();
      pruneExpired(atMs);
      const limitedModels: UsageLimitEntrySnapshot[] = [];
      const failedModels: UsageLimitEntrySnapshot[] = [];
      for (const [keyString, entry] of entries) {
        // unavailable 항목은 게이트 내부 수명(probe tombstone)으로만 존재하고 스냅샷 표면에 노출하지 않는다.
        if (entry.kind === PROVIDER_UNAVAILABLE_KIND) continue;
        (entry.kind === "limit" ? limitedModels : failedModels)
          .push(snapshotEntry(keyString, entry as UsageLimitEntry & { kind: "limit" | "failed" }));
      }
      return { limitedModels, failedModels };
    },

    /** 테스트 격리용: 모든 상태를 지운다. */
    clear(): void {
      entries.clear();
      probeLeases.clear();
      unavailableTombstones.clear();
    },
  };
}

export type UsageLimitGate = ReturnType<typeof createUsageLimitGate>;

export const globalUsageLimitGate = createUsageLimitGate();
