// [R4 2026-11-21] 스케줄 지평(horizon) 신호 조회 — 미션이 속한 스케줄 구동 워크플로
//   시리즈를 기계적으로 식별한다. 스케줄러(native-scheduler → claimScheduledRun →
//   ensureMissionForWorkflowRun)는 workflow_definitions.schedule 에 따라 주기적
//   workflow_runs(triggerSource='schedule', scheduledSlotId, runDate)를 만들고 런마다
//   새 미션을 붙인다. 따라서 '미션이 스케줄 구동인가'는 미션에 연결된 스케줄 런의 존재와
//   그 워크플로 정의의 활성 스케줄로 판정하고, '연속 실패 사이클 수'는 같은 워크플로의
//   스케줄 런 시리즈(사이클마다 새 미션)를 최신순으로 세는 것으로 산출한다.
//   모든 판정은 내구 테이블 사실만 본다 — 추론·자연어 파싱 없음.
import { and, desc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { companies, workflowDefinitions, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { computeNextRun } from "../scheduler/cron-next-run.js";
import { CHECKPOINT_MAX_STEP_ATTEMPTS } from "../workflow/checkpoint-model-flag.js";
import { hasPendingWorkflowRetryAuthority } from "../workflow/workflow-retry-in-flight.js";
import { classifyNonRestartableFailure } from "./human-card-options-contract.js";
import { evaluateOwnerHumanResolutionEvidence } from "./owner-human-card-admission-guards.js";
import { isAdoptProducerEditsEligible } from "./owner-action-class-cap.js";
import { readToolStepProducerFailure } from "./tool-step-producer-failure.js";

type StepRun = typeof workflowStepRuns.$inferSelect;

export type MissionScheduleHorizon = {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly schedule: string;
  readonly timezone: string;
  /** 이 미션을 해당 시리즈에 묶는 가장 최근 스케줄 런. */
  readonly latestScheduledRunId: string;
  readonly latestScheduledRunStatus: string;
  /** 같은 워크플로의 스케줄 런 시리즈에서 최신부터 연속된 실패 수(체크포인트 정지 running 포함). */
  readonly consecutiveFailures: number;
  /** 연속 실패 중이거나 앵커가 사실상 실패일 때 채우는 내구 비자기치유 원인 — 더 새로운 건강한 running 런에 대체되면 null. */
  readonly nonSelfHealingReason: string | null;
  /** 활성 스케줄의 다음 발생 시각 — 없으면 지평이 닫힌 것(게이트 미적용). */
  readonly nextScheduledRunAt: Date | null;
};

/** 연속 실패 집계에 사용하는 시리즈 런 조회 상한. */
const SCHEDULE_SERIES_LOOKBACK = 10;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value : null;

/** running 스케줄 런은 실패 step 이 있고 active/retrying step 이 전혀 없을 때만 실패 사이클로 센다. */
function isEffectivelyFailedScheduledRun(run: { status: string }, steps: readonly StepRun[]): boolean {
  if (run.status === "failed") return true;
  if (run.status !== "running") return false;
  if (!steps.some((step) => step.status === "failed")) return false;
  return !steps.some((step) => step.status === "running" || step.status === "queued"
    || hasPendingWorkflowRetryAuthority(step));
}

function durableStepNonSelfHealingReason(step: StepRun): string | null {
  const metadata = asRecord(step.metadata);
  const invocation = asRecord(metadata.toolInvocation);
  const toolResult = asRecord(metadata.toolResult);
  const failureText = [invocation.dispatchError, step.lastDispatchErrorSummary].map(nonEmpty).filter(Boolean).join("\n");
  const nonRestartable = classifyNonRestartableFailure(failureText);
  if (nonRestartable) return nonRestartable;
  const diagnostic = asRecord(invocation.workProductSelectorDiagnostic);
  if (isAdoptProducerEditsEligible(invocation) || diagnostic.kind === "bytes_mismatch"
    || /_bytes_mismatch/i.test(failureText)) return "checkpoint_artifact_conflict";
  const producerFailure = readToolStepProducerFailure(toolResult.failure ?? invocation.dispatchFailure);
  if (producerFailure?.retryability === "permanent") return `permanent_producer_failure:${producerFailure.code}`;
  if (step.retryCount >= CHECKPOINT_MAX_STEP_ATTEMPTS) return "step_attempt_cap_exceeded";
  return null;
}

/** 앵커 런의 실패 step 또는 제출 evidence 에서만 비자기치유 원인을 읽는다. */
function durableNonSelfHealingReason(anchorSteps: readonly StepRun[], evidence: unknown): string | null {
  for (const step of anchorSteps) {
    const reason = durableStepNonSelfHealingReason(step);
    if (reason) return reason;
  }
  const parsed = evaluateOwnerHumanResolutionEvidence(evidence);
  if (parsed.ok && (parsed.evidence.cause === "missing_tool_grant" || parsed.evidence.cause === "missing_external_input")) {
    return parsed.evidence.cause;
  }
  return null;
}

/** R4 성급 상정 차단의 단일 순수 게이트 — 다음 실행이 있고 아직 첫 사이클이며 비자기치유가 아닐 때만 막는다. */
export function shouldBlockPrematureScheduledHumanSubmission(horizon: MissionScheduleHorizon | null | undefined): boolean {
  return Boolean(horizon && horizon.nextScheduledRunAt
    && horizon.consecutiveFailures < 2 && !horizon.nonSelfHealingReason);
}

/**
 * 미션의 스케줄 지평을 읽는다.
 * - 미션에 스케줄러 생성 런이 없거나, 그 워크플로가 더 이상 활성 스케줄을 갖지
 *   않으면(정의 비활성/스케줄 제거) null — 게이트 미적용.
 * - cron 다음 발생 계산은 스케줄러와 같은 computeNextRun 을 쓴다
 *   (workflow.timezone → company.timezone → 'UTC' 순, 후보 산출과 동일한 우선순위).
 * - evidence 는 선택적 trailing 인자다(기존 4인자 호출과 하위호환).
 */
export async function readMissionScheduleHorizon(
  db: Pick<Db, "select">,
  companyId: string,
  missionId: string,
  now = new Date(),
  evidence?: unknown,
): Promise<MissionScheduleHorizon | null> {
  const isScheduledRun = or(
    eq(workflowRuns.triggerSource, "schedule"),
    isNotNull(workflowRuns.scheduledSlotId),
  );

  // 이 미션을 스케줄 시리즈에 묶는 가장 최근 스케줄 런 — 시리즈(워크플로) 식별 앵커.
  const [anchor] = await db
    .select({
      id: workflowRuns.id,
      workflowId: workflowRuns.workflowId,
      status: workflowRuns.status,
    })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.missionId, missionId),
      isScheduledRun,
    ))
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(1);
  if (!anchor) return null;

  const [definition] = await db
    .select({
      id: workflowDefinitions.id,
      name: workflowDefinitions.name,
      status: workflowDefinitions.status,
      schedule: workflowDefinitions.schedule,
      timezone: workflowDefinitions.timezone,
    })
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.id, anchor.workflowId))
    .limit(1);
  const schedule = definition?.schedule?.trim();
  if (!definition || definition.status !== "active" || !schedule) return null;

  // 같은 워크플로의 스케줄 런 시리즈를 최신순으로 훑어 연속 실패를 센다.
  // 완료/취소/건강한 running 은 연쇄를 끊고, 체크포인트 정지 running 은 실패로 센다.
  const recent = await db
    .select({ id: workflowRuns.id, status: workflowRuns.status })
    .from(workflowRuns)
    .where(and(
      eq(workflowRuns.companyId, companyId),
      eq(workflowRuns.workflowId, anchor.workflowId),
      isScheduledRun,
    ))
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(SCHEDULE_SERIES_LOOKBACK);

  const inspectRunIds = [...new Set([anchor.id, ...recent.filter((run) => run.status === "running").map((run) => run.id)])];
  const stepRows = inspectRunIds.length === 0 ? [] : await db
    .select()
    .from(workflowStepRuns)
    .where(inArray(workflowStepRuns.workflowRunId, inspectRunIds));
  const stepsByRun = new Map<string, StepRun[]>();
  for (const step of stepRows) {
    const rows = stepsByRun.get(step.workflowRunId) ?? [];
    rows.push(step);
    stepsByRun.set(step.workflowRunId, rows);
  }

  let consecutiveFailures = 0;
  for (const run of recent) {
    if (!isEffectivelyFailedScheduledRun(run, stepsByRun.get(run.id) ?? [])) break;
    consecutiveFailures += 1;
  }

  const anchorSteps = stepsByRun.get(anchor.id) ?? [];
  const anchorFailedSteps = anchorSteps.filter((step) => step.status === "failed");
  const anchorIndex = recent.findIndex((run) => run.id === anchor.id);
  const newerRuns = anchorIndex === -1 ? recent : recent.slice(0, anchorIndex);
  const supersededByHealthyRunning = newerRuns.some((run) =>
    run.status === "running" && !isEffectivelyFailedScheduledRun(run, stepsByRun.get(run.id) ?? []));
  const anchorEffectivelyFailed = isEffectivelyFailedScheduledRun(anchor, anchorSteps);
  const nonSelfHealingReason = !supersededByHealthyRunning && (consecutiveFailures >= 1 || anchorEffectivelyFailed)
    ? durableNonSelfHealingReason(anchorFailedSteps, evidence)
    : null;

  const [company] = await db
    .select({ timezone: companies.timezone })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  const timezone = definition.timezone ?? company?.timezone ?? "UTC";
  const nextScheduledRunAt = computeNextRun(schedule, timezone, now);

  return {
    workflowId: anchor.workflowId,
    workflowName: definition.name,
    schedule,
    timezone,
    latestScheduledRunId: anchor.id,
    latestScheduledRunStatus: anchor.status,
    consecutiveFailures,
    nonSelfHealingReason,
    nextScheduledRunAt,
  };
}
