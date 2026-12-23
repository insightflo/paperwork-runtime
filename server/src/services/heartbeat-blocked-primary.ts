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
//   - 진짜 adapter_fallback 런(실패 경로가 만든 후계)은 자기 폴백 target 위에서 판정만 하고 다시
//     대체하지 않는다(무한 전환 금지). 상속 스탬프(rework r2)도 매 클레임마다 재계산한다.
//   - [rework r4] 만료 outage 홀드 위의 target 은 그 target 의 프로브 리스를 소유한 run 만 시작한다:
//     substitute 후보도 이 run 의 id 로 프로브(다른 run 이 잡으면 다음 후보 → 없으면
//     provider_probe_in_flight), checkpoint 불일치는 프로브 이전 판정, inspect 는 게이트 불변(peek),
//     프로브 후 persist 실패 시 리스 반납 후 같은 에러 재throw.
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
import { writeQueuedHeartbeatRunContextSnapshot } from "./heartbeat-queue-lifecycle.js";
import { readNonEmptyString, resolveAdapterFallbackAttempt } from "./heartbeat-run-context.js";
import { buildProviderUnavailableTargetKey } from "./provider-unavailable.js";
import { globalUsageLimitGate, type UsageLimitKey } from "./usage-limit-gate.js";

type HeartbeatRunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = { id: string; adapterType: string; adapterConfig: unknown };

export type BlockedPrimaryClaimDecision =
  | { kind: "proceed"; run: HeartbeatRunRow; probeAcquired: boolean }
  | { kind: "wait"; reason: string };

const CHECKPOINT_ADAPTER_MISMATCH = "provider_block_substitution_checkpoint_adapter_mismatch";

/** substitution 스탬프가 덮어쓰는 필드(진짜 폴백 런에는 적용하지 않는다). [r4 row 10] 폴백 enqueue 가
 * 후계 컨텍스트에서 같은 필드를 벗겨내도록 공유한다. */
export const SUBSTITUTION_OVERLAY_KEYS = [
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
  // [rework r1] provider-less 후보도 실제 실행 키(entry ?? config)로 조회해야 자기 블록을 찾는다.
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
  | { kind: "substitute"; desired: Record<string, unknown>; probeAcquired: boolean }
  | { kind: "strip"; probeAcquired: boolean };

/**
 * 읽기 전용 평가. probeMode "claim" 은 프로브 리스를 획득한 채 유지하고(클레임 경로), "inspect" 는
 * [rework r4 row 9] peek(비변형)으로 같은 답만 확인한다 — 리스를 만들거나 지우지 않는다.
 */
async function evaluateBlockedPrimary(input: {
  db: Db; run: HeartbeatRunRow; agent: AgentRow; now: Date; probeMode: "claim" | "inspect";
}): Promise<BlockedPrimaryEvaluation> {
  const nowMs = input.now.getTime();
  const context = parseObject(input.run.contextSnapshot);
  const agentConfig = parseObject(input.agent.adapterConfig);
  const substitutionStamp = readProviderBlockSubstitutionRunId({ run: input.run, context });
  // [rework r2] 상속 스탬프: 자식이 부모 컨텍스트의 스탬프={부모 id} + fallback* 오버레이를 그대로 가진다.
  const inheritedStamp = readInheritedProviderBlockSubstitutionStamp(input.run, context);

  const probeTarget = (targetKey: UsageLimitKey): { probeAcquired: boolean } | { wait: string } => {
    const probe = input.probeMode === "inspect"
      ? globalUsageLimitGate.peekProviderProbe(targetKey, input.run.id, { nowMs })
      : globalUsageLimitGate.claimProviderProbe(targetKey, input.run.id, { nowMs });
    if (probe === "wait" || probe === "blocked") return { wait: "provider_probe_in_flight" };
    return { probeAcquired: probe === "admitted" };
  };
  // [rework r4 rows 2/3/5/11] checkpoint adapterType 이 실행할 target 과 다르면 프로브 이전에 기다린다
  //   (own/inherited 무관) — 리스를 든 채 기다리면 15분 유지, 잘못된 어댑터 strip 은 adapter_type_changed.
  const checkpointAdapterMismatch = (targetAdapterType: string): boolean => {
    const checkpoint = readTurnBudgetContinuationCheckpoint(context);
    return checkpoint !== null && checkpoint.adapterType !== targetAdapterType;
  };

  // (1) 진짜 adapter_fallback 런: 자기 target(폴백 오버레이)이 막히면 기다린다 — 다시 대체하지 않는다(루프 금지).
  //   [rework r2] 상속 스탬프 run 은 진짜 폴백 런이 아니다 — 부모가 찍은 turnBudgetContinuationFallbackRunId 로 통과 못하게 막는다.
  if (!substitutionStamp && inheritedStamp === null && isValidAdapterFallbackRetryRun({ run: input.run, context })) {
    const target = buildProviderUnavailableTargetKey({
      adapterType: readNonEmptyString(context.fallbackAdapterType) ?? input.agent.adapterType,
      entry: { provider: readNonEmptyString(context.fallbackProvider), model: readNonEmptyString(context.fallbackModel) },
      config: agentConfig,
    });
    if (globalUsageLimitGate.isProviderUnavailable(target, nowMs).unavailable) {
      return { kind: "wait", reason: "provider_unavailable_fallback_target_blocked" };
    }
    const probe = probeTarget(target);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    return { kind: "proceed", probeAcquired: probe.probeAcquired };
  }

  // (2) 이슈 provider/model/command 오버라이드는 run 을 고정한다: 대체 대신 고정 target 기준으로만
  //   기다린다. [r2] 만료 tombstone 위 고정 target 은 프로브 1회 규칙, 스탬프(자신/상속)는 벗겨 핀이 이긴다.
  //   [r4 rows 2/11] checkpoint 불일치는 프로브보다 먼저 판정.
  const pinnedTarget = await resolvePinnedIssueOverrideTarget(input.db, input.run, input.agent);
  if (pinnedTarget !== null) {
    if (globalUsageLimitGate.isProviderUnavailable(pinnedTarget, nowMs).unavailable) {
      return { kind: "wait", reason: "provider_unavailable_issue_override_pinned" };
    }
    if ((substitutionStamp !== null || inheritedStamp !== null) && checkpointAdapterMismatch(input.agent.adapterType)) {
      return { kind: "wait", reason: CHECKPOINT_ADAPTER_MISMATCH };
    }
    const probe = probeTarget(pinnedTarget);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    if (substitutionStamp === null && inheritedStamp === null) return { kind: "proceed", probeAcquired: probe.probeAcquired };
    return { kind: "strip", probeAcquired: probe.probeAcquired };
  }

  // (3) 1차 target(스탬프를 벗겨낸 상태)이 막히지 않았으면 재입장 프로브(1회) 후 그대로 1차로 실행한다.
  //   [r2] 상속 스탬프도 같은 strip 경로. [r4 rows 3/11] checkpoint 불일치는 프로브 이전 판정.
  const primaryKey = buildProviderUnavailableTargetKey({ adapterType: input.agent.adapterType, config: agentConfig });
  if (!globalUsageLimitGate.isProviderUnavailable(primaryKey, nowMs).unavailable) {
    if ((substitutionStamp !== null || inheritedStamp !== null) && checkpointAdapterMismatch(input.agent.adapterType)) {
      return { kind: "wait", reason: CHECKPOINT_ADAPTER_MISMATCH };
    }
    const probe = probeTarget(primaryKey);
    if ("wait" in probe) return { kind: "wait", reason: probe.wait };
    if (substitutionStamp === null && inheritedStamp === null) return { kind: "proceed", probeAcquired: probe.probeAcquired };
    // [rework r1] strip 이 프로브를 땄다면 probeAcquired 로 넘겨야 클레임 거부 시 반납된다.
    return { kind: "strip", probeAcquired: probe.probeAcquired };
  }

  // (4) 1차가 막혔다: healthy 폴백 후보(order/maxAttempts/automatic/게이트/devin 규칙)을 고른다.
  //   재평가는 현재 후보(fallbackCandidateIndex)부터 — 계속 healthy 하면 같은 스탬프(재기록 없음),
  //   막혔으면 다음 후보로 전진. [r2] 상속 스탬프은 스탬프 없음으로 취급(0부터 재계산, 자기 id 로 재찍음).
  //   [r4 row 4] 선택 후보도 이 run 의 id 로 프로브 — 다른 run 이 잡고 있으면 다음 후보, 남은 후보가
  //   없으면 provider_probe_in_flight(모두 게이트 차단이면 기존 사유 유지).
  const fb = resolveAdapterFallbackConfig(input.agent.adapterConfig);
  if (!fb || !fb.automatic) return { kind: "wait", reason: "provider_unavailable_no_fallback" };
  const currentAttempt = substitutionStamp !== null
    ? Math.max(0, typeof context.fallbackCandidateIndex === "number" && Number.isFinite(context.fallbackCandidateIndex)
      ? Math.floor(context.fallbackCandidateIndex)
      : resolveAdapterFallbackAttempt(context) - 1)
    : 0;
  let selected: ReturnType<typeof selectNextAdapterFallbackEntry> = null;
  let probeAcquired = false;
  let sawProbeWait = false;
  const visited = new Set<number>();
  for (let cursor = currentAttempt; ;) {
    const candidate = selectNextAdapterFallbackEntry({
      fallback: fb, currentAttempt: cursor, defaultAdapterType: input.agent.adapterType,
      defaultCommand: readNonEmptyString(agentConfig.command) ?? undefined,
      isCandidateBlocked: (blockedCandidate) => isCandidateBlocked(input.run, agentConfig, blockedCandidate),
    });
    if (!candidate || visited.has(candidate.candidateIndex)) break;
    visited.add(candidate.candidateIndex);
    // [rework r4 row 5] 후보 checkpoint 불일치는 프로브 이전에 결정한다(리스 없이 대기).
    if (checkpointAdapterMismatch(candidate.resolvedAdapterType)) {
      return { kind: "wait", reason: CHECKPOINT_ADAPTER_MISMATCH };
    }
    const probe = probeTarget(buildProviderUnavailableTargetKey({
      adapterType: candidate.resolvedAdapterType,
      entry: { provider: candidate.entry.provider, model: candidate.entry.model },
      config: agentConfig,
    }));
    if ("wait" in probe) { sawProbeWait = true; cursor = candidate.candidateIndex + 1; continue; }
    selected = candidate;
    probeAcquired = probe.probeAcquired;
    break;
  }
  if (!selected) return { kind: "wait", reason: sawProbeWait ? "provider_probe_in_flight" : "provider_unavailable_all_targets_blocked" };

  // (5) 스탬프를 찍는다(retryOfRunId/wakeReason 미위조; fallbackAttempt = candidateIndex+1).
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
  return { kind: "substitute", desired, probeAcquired };
}

/** [rework r4 row 7] 결정이 바뀐 run 에 스탬프를 persist 한다 — 프로브를 든 판정 뒤의 persist 실패는
 * 리스를 반납하고 같은 에러를 되던진다(리스 15분 누수 방지). [CI conformity] queued-fenced
 * 메타데이터(contextSnapshot/updatedAt) 기록은 지정 쓰기 계층으로 보낸다(같은 WHERE/값/귀환/에러 계약). */
async function persistOrReleaseProbe(input: {
  db: Db; run: HeartbeatRunRow; desired: Record<string, unknown>; now: Date;
}): Promise<HeartbeatRunRow> {
  try {
    return (await writeQueuedHeartbeatRunContextSnapshot(input.db, input.run.id, input.desired, input.now)) ?? input.run;
  } catch (error) {
    globalUsageLimitGate.releaseProviderProbeForRun(input.run.id);
    throw error;
  }
}

/** 클레임 시점 판정. 결정이 바뀔 때만 persist 한다(stale 시계 보존). [r4 row 6] 대체 결정이 그대로여도
 * probeAcquired 실값을 보고해 클레임 거부 시 리스가 반납되게 한다. */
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
    if (unchanged) return { kind: "proceed", run: input.run, probeAcquired: evaluation.probeAcquired };
    const updated = await persistOrReleaseProbe({ db: input.db, run: input.run, desired: evaluation.desired, now });
    return { kind: "proceed", run: updated, probeAcquired: evaluation.probeAcquired };
  }
  if (evaluation.kind === "strip") {
    const updated = await persistOrReleaseProbe({ db: input.db, run: input.run, desired: stripSubstitutionOverlay(parseObject(input.run.contextSnapshot)), now });
    return { kind: "proceed", run: updated, probeAcquired: evaluation.probeAcquired };
  }
  return { kind: "proceed", run: input.run, probeAcquired: evaluation.probeAcquired };
}

/**
 * 읽기 전용 판정(S2b stale 회수용): 이 run 이 blocked-primary 때문에 클레임을 기다리는 중인가.
 * substitution/strip persist 와 프로브 획득을 하지 않는다([rework r4 row 9] peek 으로 게이트 불변).
 */
export async function isRunWaitingOnBlockedPrimary(input: {
  db: Db; run: HeartbeatRunRow; agent: AgentRow | null; now?: Date;
}): Promise<boolean> {
  if (!input.agent) return false;
  const now = input.now ?? new Date();
  const evaluation = await evaluateBlockedPrimary({ db: input.db, run: input.run, agent: input.agent, now, probeMode: "inspect" });
  return evaluation.kind === "wait";
}
