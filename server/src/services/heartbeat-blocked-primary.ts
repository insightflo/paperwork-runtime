// server/src/services/heartbeat-blocked-primary.ts
//
// [파일 목적] PROVIDER-OUTAGE-FAILOVER-1 S2 — queued run 클레임 시점의 blocked-primary 판정.
//   - 1차 target 이 계정 수준(quota/entitlement/auth)으로 게이트에 막혀 있고 healthy 폴백 후보가
//     있으면, 실패 run 없이 그 후보로 바로 시작하게 providerBlockSubstitution 스탬프를 찍는다.
//   - 후보가 없으면(모든 target 차단/이슈 오버라이드 핀/checkpoint 어댑터 불일치) 기다린다 —
//     클레임하지 않고, stale_queued 실패로 바뀌지도 않는다(S2b 가 이 판정을 다시 읽는다).
//   - 홀드 만료 후 claimProviderProbe 가 정확히 한 run 만 재입장시키고 다른 run 은 프로브가 살아
//     있는 동안 기다린다. 판정은 매 클레임마다 스탬프를 벗겨낸(stripped) 상태로 재계산하며,
//     strip 이 프로브를 획득했다면 probeAcquired 로 넘겨 클레임 거부 시 반납되게 한다.
//   - 진짜 adapter_fallback 런(실패 경로가 만든 후계)은 자기 폴백 target 위에서 판정만 하고
//     다시 대체하지 않는다(무한 전환 금지).
//   - [rework r2] 부모 run 이 찍은 substitution 스탬프를 물려받은 자식(retry/과부하 백오프/resume/
//     turn-budget continuation)은 스탬프가 자신의 id 가 아니다 — 상속 스탬프로 진짜 폴백 런인 척하지
//     않고, 매 클레임마다 벗겨 재계산한다(1차 복귀/자기 스탬프 재대체/checkpoint 불일치 시 대기).
//     이슈 오버라이드 핀도 만료 후 프로브 1회 규칙을 따르고, 핀이 스탬프 오버레이를 이긴다.
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperwork/db";
import { readTurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { parseObject } from "../adapters/utils.js";
import {
  PROVIDER_BLOCK_SUBSTITUTION_CONTEXT_KEY,
  isValidAdapterFallbackRetryRun,
  readProviderBlockSubstitutionRunId,
  resolveAdapterFallbackConfig,
  resolveAdapterFallbackThinking,
  selectNextAdapterFallbackEntry,
} from "./heartbeat-adapter-fallback.js";
import { HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE, shouldBlockDevinLocalFallbackCandidate } from "./heartbeat-adapter-routing.js";
import { parseIssueAssigneeAdapterOverrides } from "./heartbeat-assignee-adapter-overrides.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
import { buildProviderUnavailableTargetKey } from "./provider-unavailable.js";
import { globalUsageLimitGate, type UsageLimitKey } from "./usage-limit-gate.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = { id: string; adapterType: string; adapterConfig: unknown };

export type BlockedPrimaryClaimDecision =
  | { kind: "proceed"; run: HeartbeatRunRow; probeAcquired: boolean }
  | { kind: "wait"; reason: string };

/** substitution 스탬프가 덮어쓰는 필드. 재계산/해제 시 함께 벗겨낸다(진짜 폴백 런에는 적용하지 않는다). */
const SUBSTITUTION_OVERLAY_KEYS = [
  PROVIDER_BLOCK_SUBSTITUTION_CONTEXT_KEY,
  "fallbackCommand",
  "fallbackProvider",
  "fallbackModel",
  "fallbackThinking",
  "fallbackAdapterType",
  "fallbackCandidateIndex",
  "fallbackAttempt",
  "fallbackReason",
] as const;

function stripSubstitutionOverlay(context: Record<string, unknown>): Record<string, unknown> {
  const next = { ...context };
  for (const key of SUBSTITUTION_OVERLAY_KEYS) delete next[key];
  return next;
}

/** [rework r2] 다른 run(부모)의 substitution 스탬프 — 자식이 컨텍스트와 함께 물려받은 값. */
function readInheritedProviderBlockSubstitutionStamp(run: Pick<HeartbeatRunRow, "id">, context: Record<string, unknown>): string | null {
  const stamp = readNonEmptyString(context[PROVIDER_BLOCK_SUBSTITUTION_CONTEXT_KEY]);
  return stamp !== null && stamp !== run.id ? stamp : null;
}

function isCandidateBlocked(run: HeartbeatRunRow, agentConfig: Record<string, unknown>, candidate: { adapterType: string; provider?: string; model?: string }): boolean {
  // [PROVIDER-OUTAGE-FAILOVER rework r1] provider-less 후보도 실제 실행 키(entry ?? config)로 조회해야
  // 자기 블록을 찾는다 — 원시 entry(provider/model undefined)는 config provider 를 상속받지 못한다.
  const key = buildProviderUnavailableTargetKey({
    adapterType: candidate.adapterType,
    entry: { provider: candidate.provider, model: candidate.model },
    config: agentConfig,
  });
  return (
    globalUsageLimitGate.isBlocked(key).blocked
    || (candidate.adapterType === HEARTBEAT_DEVIN_LOCAL_ADAPTER_TYPE && shouldBlockDevinLocalFallbackCandidate(run.contextSnapshot))
  );
}

/** 이슈 수준 provider/model/command 오버라이드가 run 을 고정하는지(그런 경우 대체하지 않고 기다린다). */
async function resolvePinnedIssueOverrideTarget(db: Db, run: HeartbeatRunRow, agent: AgentRow): Promise<UsageLimitKey | null> {
  if (!run.issueId) return null;
  const [issue] = await db
    .select({ assigneeAgentId: issues.assigneeAgentId, assigneeAdapterOverrides: issues.assigneeAdapterOverrides })
    .from(issues)
    .where(and(eq(issues.id, run.issueId), eq(issues.companyId, run.companyId)))
    .limit(1);
  if (!issue || issue.assigneeAgentId !== run.agentId) return null;
  const overrides = parseIssueAssigneeAdapterOverrides(issue.assigneeAdapterOverrides);
  const overrideConfig = overrides?.adapterConfig ? parseObject(overrides.adapterConfig) : {};
  const pinned =
    readNonEmptyString(overrideConfig.provider) ?? readNonEmptyString(overrideConfig.model) ?? readNonEmptyString(overrideConfig.command);
  if (pinned === null) return null;
  return buildProviderUnavailableTargetKey({
    adapterType: agent.adapterType,
    entry: { provider: readNonEmptyString(overrideConfig.provider), model: readNonEmptyString(overrideConfig.model) },
    config: parseObject(agent.adapterConfig),
  });
}

type BlockedPrimaryEvaluation =
  | { kind: "proceed"; probeAcquired: boolean }
  | { kind: "wait"; reason: string }
  | { kind: "substitute"; desired: Record<string, unknown> }
  | { kind: "strip"; probeAcquired: boolean };

/**
 * 읽기 전용 평가. probeMode "claim" 은 프로브 리스를 획득한 채 유지하고(클레임 경로),
 * "inspect" 는 획득 없이 확인만 한다(획득되면 즉시 반납 — stale 회수 경로).
 */
async function evaluateBlockedPrimary(input: {
  db: Db; run: HeartbeatRunRow; agent: AgentRow; now: Date; probeMode: "claim" | "inspect";
}): Promise<BlockedPrimaryEvaluation> {
  const nowMs = input.now.getTime();
  const context = parseObject(input.run.contextSnapshot);
  const agentConfig = parseObject(input.agent.adapterConfig);
  const substitutionStamp = readProviderBlockSubstitutionRunId({ run: input.run, context });
  // [rework r2] 상속 스탬프: 자식(retry/overload backoff/resume/turn-budget continuation)이 부모
  //   컨텍스트의 providerBlockSubstitution={부모 id} + fallback* 오버레이를 그대로 가진다.
  const inheritedStamp = readInheritedProviderBlockSubstitutionStamp(input.run, context);

  const probeDecision = (targetKey: UsageLimitKey): { probeAcquired: boolean } | { wait: string } => {
    if (input.probeMode === "inspect") {
      const probe = globalUsageLimitGate.claimProviderProbe(targetKey, input.run.id, { nowMs });
      if (probe === "wait" || probe === "blocked") return { wait: "provider_probe_in_flight" };
      if (probe === "admitted") globalUsageLimitGate.releaseProviderProbeForRun(input.run.id);
      return { probeAcquired: false };
    }
    const probe = globalUsageLimitGate.claimProviderProbe(targetKey, input.run.id, { nowMs });
    if (probe === "wait" || probe === "blocked") return { wait: "provider_probe_in_flight" };
    return { probeAcquired: probe === "admitted" };
  };

  // (1) 진짜 adapter_fallback 런: 자기 target(폴백 오버레이)이 막히면 기다린다 — 다시 대체하지 않는다(루프 금지).
  //   [rework r2] 상속 스탬프를 가진 run 은 진짜 폴백 런이 아니다(fallback* 은 부모의 substitution 이
  //   썼다) — 부모가 유효 폴백이라 찍은 turnBudgetContinuationFallbackRunId 로 통과하지 못하게 막는다.
  if (!substitutionStamp && inheritedStamp === null && isValidAdapterFallbackRetryRun({ run: input.run, context })) {
    const target = buildProviderUnavailableTargetKey({
      adapterType: readNonEmptyString(context.fallbackAdapterType) ?? input.agent.adapterType,
      entry: { provider: readNonEmptyString(context.fallbackProvider), model: readNonEmptyString(context.fallbackModel) },
      config: agentConfig,
    });
    if (globalUsageLimitGate.isProviderUnavailable(target, nowMs).unavailable) {
      return { kind: "wait", reason: "provider_unavailable_fallback_target_blocked" };
    }
    const probe = probeDecision(target);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    return { kind: "proceed", probeAcquired: probe.probeAcquired };
  }

  // (2) 이슈 provider/model/command 오버라이드는 run 을 고정한다: 대체 대신 고정 target 기준으로만
  //   기다린다. [rework r2] 고정 target 이 만료 tombstone 위에 있으면 다른 target 과 같은 프로브
  //   1회 규칙을 적용하고(만료 후 정확히 한 run 만 재입장), run 이 대체 스탬프(자신/상속)를 가지고
  //   있으면 벗겨 핀이 오버레이를 이기게 한다. 상속 스탬프의 회전은 checkpoint adapterType 이
  //   고정 target(1차 포함)과 다르면 허용하지 않는다(세션 덮어쓰기 금지).
  const pinnedTarget = await resolvePinnedIssueOverrideTarget(input.db, input.run, input.agent);
  if (pinnedTarget !== null) {
    if (globalUsageLimitGate.isProviderUnavailable(pinnedTarget, nowMs).unavailable) {
      return { kind: "wait", reason: "provider_unavailable_issue_override_pinned" };
    }
    const probe = probeDecision(pinnedTarget);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    if (substitutionStamp === null && inheritedStamp === null) return { kind: "proceed", probeAcquired: probe.probeAcquired };
    if (inheritedStamp !== null) {
      const checkpoint = readTurnBudgetContinuationCheckpoint(context);
      if (checkpoint && checkpoint.adapterType !== input.agent.adapterType) {
        return { kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" };
      }
    }
    return { kind: "strip", probeAcquired: probe.probeAcquired };
  }

  // (3) 1차 target(스탬프를 벗겨낸 상태)이 막히지 않았으면 재입장 프로브(1회) 후 그대로 1차로 실행한다.
  //   [rework r2] 상속 스탬프도 자신의 스탬프와 같은 strip 경로를 탄다(부모 오버레이를 벗겨 1차로
  //   되돌린다). 다만 turn-budget continuation 의 checkpoint adapterType 이 1차와 다르면 — 부모가
  //   대체 실행 중 남긴 세션 위에서 1차를 돌리는 것 — 회전 대신 기다린다(진짜 폴백 런 규칙과 동일).
  const primaryKey = buildProviderUnavailableTargetKey({ adapterType: input.agent.adapterType, config: agentConfig });
  if (!globalUsageLimitGate.isProviderUnavailable(primaryKey, nowMs).unavailable) {
    const probe = probeDecision(primaryKey);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    if (substitutionStamp === null && inheritedStamp === null) return { kind: "proceed", probeAcquired: probe.probeAcquired };
    // [rework r1] strip 이 프로브를 땄다면 probeAcquired 로 넘겨야 클레임 거부 시 반납된다.
    if (inheritedStamp !== null) {
      const checkpoint = readTurnBudgetContinuationCheckpoint(context);
      if (checkpoint && checkpoint.adapterType !== input.agent.adapterType) {
        return { kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" };
      }
    }
    return { kind: "strip", probeAcquired: probe.probeAcquired };
  }

  // (4) 1차가 막혔다: healthy 폴백 후보(order/maxAttempts/automatic/게이트/devin 규칙)를 고른다.
  //   이미 스탬프된 run 의 재평가는 "현재" 후보(fallbackCandidateIndex)부터 다시 고른다 —
  //   여전히 healthy 하면 같은 스탬프(재기록 없음), 막혔으면 다음 후보로 전진한다.
  //   [rework r2] 상속 스탬프는 이 판정에서 "스탬프 없음"으로 취급된다 — 후보 선택과 시도 횟수를
  //   스탬프가 없던 run 처럼 0부터 다시 계산하고 자신의 id 로 다시 찍는다(부모의 시도 소진 상속 금지).
  const fb = resolveAdapterFallbackConfig(input.agent.adapterConfig);
  if (!fb || !fb.automatic) return { kind: "wait", reason: "provider_unavailable_no_fallback" };
  const currentAttempt = substitutionStamp !== null
    ? Math.max(0, typeof context.fallbackCandidateIndex === "number" && Number.isFinite(context.fallbackCandidateIndex)
      ? Math.floor(context.fallbackCandidateIndex)
      : resolveAdapterFallbackAttempt(context) - 1)
    : 0;
  const selected = selectNextAdapterFallbackEntry({
    fallback: fb,
    currentAttempt,
    defaultAdapterType: input.agent.adapterType,
    defaultCommand: readNonEmptyString(agentConfig.command) ?? undefined,
    isCandidateBlocked: (candidate) => isCandidateBlocked(input.run, agentConfig, candidate),
  });
  if (!selected) return { kind: "wait", reason: "provider_unavailable_all_targets_blocked" };

  // (5) turn-budget checkpoint 의 adapterType 이 후보와 다르면 회전 금지: 대체하지 않고 기다린다.
  const checkpoint = readTurnBudgetContinuationCheckpoint(context);
  if (checkpoint && checkpoint.adapterType !== selected.resolvedAdapterType) {
    return { kind: "wait", reason: "provider_block_substitution_checkpoint_adapter_mismatch" };
  }

  // (6) 스탬프를 찍는다(retryOfRunId/wakeReason 은 위조하지 않는다; fallbackAttempt = candidateIndex+1).
  const attempt = selected.candidateIndex + 1;
  const thinking = selected.entry.thinking ?? resolveAdapterFallbackThinking(fb, attempt);
  const desired: Record<string, unknown> = {
    ...stripSubstitutionOverlay(context),
    [PROVIDER_BLOCK_SUBSTITUTION_CONTEXT_KEY]: input.run.id,
    fallbackReason: "provider_block_substitution",
    fallbackAttempt: attempt,
    fallbackCandidateIndex: selected.candidateIndex,
    ...(selected.resolvedCommand ? { fallbackCommand: selected.resolvedCommand } : {}),
    ...(selected.entry.provider ? { fallbackProvider: selected.entry.provider } : {}),
    ...(selected.entry.model ? { fallbackModel: selected.entry.model } : {}),
    ...(thinking ? { fallbackThinking: thinking } : {}),
    ...(selected.resolvedAdapterType !== input.agent.adapterType ? { fallbackAdapterType: selected.resolvedAdapterType } : {}),
  };
  return { kind: "substitute", desired };
}

async function persistSubstitutionContext(input: {
  db: Db; run: HeartbeatRunRow; desired: Record<string, unknown>; now: Date;
}): Promise<HeartbeatRunRow> {
  const [updated] = await input.db
    .update(heartbeatRuns)
    .set({ contextSnapshot: input.desired, updatedAt: input.now })
    .where(and(eq(heartbeatRuns.id, input.run.id), eq(heartbeatRuns.status, "queued")))
    .returning();
  return updated ?? input.run;
}

/**
 * 클레임 시점 blocked-primary 판정. 결정이 바뀔 때만 contextSnapshot 을 persist 해서
 * stale 시계를 초기화하지 않는다("persist only when the decision changes").
 */
export async function resolveBlockedPrimaryClaim(input: {
  db: Db; run: HeartbeatRunRow; agent: AgentRow | null; now?: Date;
}): Promise<BlockedPrimaryClaimDecision> {
  if (!input.agent) return { kind: "proceed", run: input.run, probeAcquired: false };
  const now = input.now ?? new Date();
  const evaluation = await evaluateBlockedPrimary({ db: input.db, run: input.run, agent: input.agent, now, probeMode: "claim" });
  if (evaluation.kind === "wait") return { kind: "wait", reason: evaluation.reason };
  if (evaluation.kind === "substitute") {
    // 결정이 바뀌지 않았으면(같은 후보 스탬프) persist 하지 않는다(stale 시계 보존).
    const context = parseObject(input.run.contextSnapshot);
    const unchanged = SUBSTITUTION_OVERLAY_KEYS.every(
      (key) => JSON.stringify(evaluation.desired[key] ?? null) === JSON.stringify(context[key] ?? null),
    );
    if (unchanged) return { kind: "proceed", run: input.run, probeAcquired: false };
    const updated = await persistSubstitutionContext({ db: input.db, run: input.run, desired: evaluation.desired, now });
    return { kind: "proceed", run: updated, probeAcquired: false };
  }
  if (evaluation.kind === "strip") {
    const updated = await persistSubstitutionContext({ db: input.db, run: input.run, desired: stripSubstitutionOverlay(parseObject(input.run.contextSnapshot)), now });
    return { kind: "proceed", run: updated, probeAcquired: evaluation.probeAcquired };
  }
  return { kind: "proceed", run: input.run, probeAcquired: evaluation.probeAcquired };
}

/**
 * 읽기 전용 판정(S2b stale 회수용): 이 run 이 blocked-primary 때문에 클레임을 기다리는 중인가.
 * substitution/strip persist 와 프로브 획득을 하지 않는다.
 */
export async function isRunWaitingOnBlockedPrimary(input: {
  db: Db; run: HeartbeatRunRow; agent: AgentRow | null; now?: Date;
}): Promise<boolean> {
  if (!input.agent) return false;
  const now = input.now ?? new Date();
  const evaluation = await evaluateBlockedPrimary({ db: input.db, run: input.run, agent: input.agent, now, probeMode: "inspect" });
  return evaluation.kind === "wait";
}
