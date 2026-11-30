// server/src/services/missions/mission-wake-guards.ts
//
// [파일 목적] 미션 깨움 요청의 구조화된 중복/종결 가드.
//   자연어 코멘트를 파싱하지 않고 mission/plan/run/execution-unit 상태와 durable claim 만 읽는다.
import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import type { MissionExecutionUnit } from "./mission-execution-sources.js";
import { MISSION_RUNTIME_WORK_BLOCKING_STATUSES } from "./mission-runtime-admission.js";

const CLOSEOUT_WAKE_EVENT = "mission_terminal_closeout_wake";
const CLOSEOUT_WAKE_REASON = "mission_terminal_run_closeout";
const WAKE_LAYER = "mission_owner_recovery";
const LIVE_WAKE_STATUSES = new Set(["queued", "claimed", "deferred_issue_execution"]);
const LIVE_RUN_STATUSES = new Set(["queued", "running"]);
const TERMINAL_UNIT_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out"]);

export interface MissionTerminalCloseoutFingerprint {
  schemaVersion: 1;
  missionId: string;
  planId: string;
  terminalRunId: string;
  terminalRunStatus: string;
  openUnitStates: Array<{ type: string; id: string; status: string }>;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonical(entry)]));
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

/** 실행 스냅샷의 열린 단위 상태만 deterministic 하게 정렬해 closeout fingerprint 에 넣는다. */
export function buildMissionTerminalCloseoutFingerprint(input: {
  missionId: string;
  planId: string;
  terminalRunId: string;
  terminalRunStatus: string;
  executionUnits: readonly MissionExecutionUnit[];
}): MissionTerminalCloseoutFingerprint {
  const openUnitStates = input.executionUnits
    .filter((unit) => !TERMINAL_UNIT_STATUSES.has(unit.status))
    .map((unit) => ({
      type: unit.sourceRef.type,
      id: unit.sourceRef.id,
      status: unit.status,
    }))
    .sort((left, right) =>
      left.type.localeCompare(right.type)
      || left.id.localeCompare(right.id)
      || left.status.localeCompare(right.status));
  return {
    schemaVersion: 1,
    missionId: input.missionId,
    planId: input.planId,
    terminalRunId: input.terminalRunId,
    terminalRunStatus: input.terminalRunStatus,
    openUnitStates,
  };
}

export function missionTerminalCloseoutFingerprintHash(fingerprint: MissionTerminalCloseoutFingerprint): string {
  return createHash("sha256").update(canonicalJson(fingerprint)).digest("hex").slice(0, 16);
}

export function buildMissionTerminalCloseoutWakeKey(input: {
  missionId: string;
  terminalRunId: string;
  fingerprintHash: string;
  sequence: number;
}): string {
  return `mission-terminal-closeout:${input.missionId}:${input.terminalRunId}:${input.fingerprintHash}:${input.sequence}`;
}

function readFingerprint(value: unknown): MissionTerminalCloseoutFingerprint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) return null;
  if (typeof record.missionId !== "string" || typeof record.planId !== "string"
    || typeof record.terminalRunId !== "string" || typeof record.terminalRunStatus !== "string") return null;
  if (!Array.isArray(record.openUnitStates)) return null;
  const openUnitStates: MissionTerminalCloseoutFingerprint["openUnitStates"] = [];
  for (const entry of record.openUnitStates) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const unit = entry as Record<string, unknown>;
    if (typeof unit.type !== "string" || typeof unit.id !== "string" || typeof unit.status !== "string") return null;
    openUnitStates.push({ type: unit.type, id: unit.id, status: unit.status });
  }
  return {
    schemaVersion: 1,
    missionId: record.missionId,
    planId: record.planId,
    terminalRunId: record.terminalRunId,
    terminalRunStatus: record.terminalRunStatus,
    openUnitStates,
  };
}

function readClaimFingerprint(payload: unknown): MissionTerminalCloseoutFingerprint | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (record.schemaVersion !== 1 || record.kind !== CLOSEOUT_WAKE_EVENT) return null;
  return readFingerprint(record.fingerprint);
}

async function readCloseoutClaimState(db: Db, input: {
  companyId: string;
  missionId: string;
  terminalRunId: string;
}): Promise<{ latestFingerprint: MissionTerminalCloseoutFingerprint | null; claimCount: number }> {
  const terminalRunFilter = sql`${workflowTransitionEvents.payload} ->> 'terminalRunId' = ${input.terminalRunId}`;
  const baseWhere = and(
    eq(workflowTransitionEvents.companyId, input.companyId),
    eq(workflowTransitionEvents.missionId, input.missionId),
    eq(workflowTransitionEvents.eventType, CLOSEOUT_WAKE_EVENT),
    eq(workflowTransitionEvents.layer, WAKE_LAYER),
    terminalRunFilter,
  );
  const [latest, countRow] = await Promise.all([
    db.select({ payload: workflowTransitionEvents.payload })
      .from(workflowTransitionEvents)
      .where(baseWhere)
      .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db.select({ count: sql<number>`count(*)::int` })
      .from(workflowTransitionEvents)
      .where(baseWhere)
      .then((rows) => rows[0] ?? null),
  ]);
  return {
    latestFingerprint: latest ? readClaimFingerprint(latest.payload) : null,
    claimCount: countRow?.count ?? 0,
  };
}

async function hasActiveCloseoutWake(db: Db, input: {
  companyId: string;
  missionId: string;
  idempotencyKey: string;
}): Promise<boolean> {
  const rows = await db
    .select({
      wakeStatus: agentWakeupRequests.status,
      runStatus: heartbeatRuns.status,
    })
    .from(agentWakeupRequests)
    .leftJoin(heartbeatRuns, eq(agentWakeupRequests.runId, heartbeatRuns.id))
    .where(and(
      eq(agentWakeupRequests.companyId, input.companyId),
      eq(agentWakeupRequests.missionId, input.missionId),
      eq(agentWakeupRequests.reason, CLOSEOUT_WAKE_REASON),
      eq(agentWakeupRequests.idempotencyKey, input.idempotencyKey),
    ))
    .limit(4);
  return rows.some((row) =>
    LIVE_WAKE_STATUSES.has(row.wakeStatus)
    || (row.runStatus !== null && LIVE_RUN_STATUSES.has(row.runStatus)));
}

export type MissionTerminalCloseoutWakeOutcome =
  | "requested"
  | "suppressed_duplicate"
  | "suppressed_in_flight"
  | "suppressed_claim_conflict"
  | "callback_failed";

/** terminal-run/plan-running mismatch closeout wake 를 fingerprint 최신성 기준으로 1회만 청구한다.
 *   읽기/형식 불량은 fail-open(깨움), 같은 fingerprint 연속은 fail-closed(중복 억제)다.
 */
export async function requestMissionTerminalCloseoutWake(db: Db, input: {
  companyId: string;
  missionId: string;
  planId: string;
  planUnitKey: string;
  terminalRunId: string;
  terminalRunStatus: string;
  executionUnits: readonly MissionExecutionUnit[];
  oversightIssueId: string | null;
  requestWake: (idempotencyKey: string) => Promise<unknown> | unknown;
}): Promise<MissionTerminalCloseoutWakeOutcome> {
  const fingerprint = buildMissionTerminalCloseoutFingerprint({
    missionId: input.missionId,
    planId: input.planId,
    terminalRunId: input.terminalRunId,
    terminalRunStatus: input.terminalRunStatus,
    executionUnits: input.executionUnits,
  });
  const fingerprintHash = missionTerminalCloseoutFingerprintHash(fingerprint);
  const fingerprintJson = canonicalJson(fingerprint);

  let claimState: Awaited<ReturnType<typeof readCloseoutClaimState>> | null = null;
  try {
    claimState = await readCloseoutClaimState(db, {
      companyId: input.companyId,
      missionId: input.missionId,
      terminalRunId: input.terminalRunId,
    });
  } catch (err) {
    logger.warn({ err, companyId: input.companyId, missionId: input.missionId, terminalRunId: input.terminalRunId },
      "mission terminal closeout claim read failed; failing open to wake");
  }

  if (claimState?.latestFingerprint && canonicalJson(claimState.latestFingerprint) === fingerprintJson) {
    return "suppressed_duplicate";
  }

  const sequence = (claimState?.claimCount ?? 0) + 1;
  const idempotencyKey = buildMissionTerminalCloseoutWakeKey({
    missionId: input.missionId,
    terminalRunId: input.terminalRunId,
    fingerprintHash,
    sequence,
  });

  let claimed = false;
  try {
    const inserted = await db.insert(workflowTransitionEvents).values({
      companyId: input.companyId,
      missionId: input.missionId,
      issueId: input.oversightIssueId,
      eventType: CLOSEOUT_WAKE_EVENT,
      layer: WAKE_LAYER,
      idempotencyKey,
      payload: {
        schemaVersion: 1,
        kind: CLOSEOUT_WAKE_EVENT,
        missionId: input.missionId,
        planId: input.planId,
        planUnitKey: input.planUnitKey,
        terminalRunId: input.terminalRunId,
        terminalRunStatus: input.terminalRunStatus,
        fingerprintHash,
        fingerprint,
        sequence,
      },
    }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
    claimed = inserted.length > 0;
  } catch (err) {
    // 중복 증명이 불가능할 때는 closeout 을 놓치는 쪽보다 한 번 더 깨우는 쪽이 안전하다.
    claimed = true;
    logger.warn({ err, companyId: input.companyId, missionId: input.missionId, terminalRunId: input.terminalRunId },
      "mission terminal closeout claim write failed; failing open to wake");
  }
  if (!claimed) return "suppressed_claim_conflict";

  try {
    if (await hasActiveCloseoutWake(db, {
      companyId: input.companyId,
      missionId: input.missionId,
      idempotencyKey,
    })) return "suppressed_in_flight";
  } catch (err) {
    logger.warn({ err, companyId: input.companyId, missionId: input.missionId, terminalRunId: input.terminalRunId },
      "mission terminal closeout in-flight probe failed; failing open to wake");
  }

  try {
    await input.requestWake(idempotencyKey);
    return "requested";
  } catch (err) {
    logger.warn({ err, missionId: input.missionId }, "mission terminal closeout wake callback failed");
    return "callback_failed";
  }
}

/** 이미 실행 차단 상태인 mission 을 손에 들고 있는 caller 에 한해 heartbeat queue 진입 자체를 막는다. */
export function skipWakeupWhenMissionBlocksWork<TInput extends { mission: { status: string } }, TResult>(
  handler: ((input: TInput) => TResult) | undefined,
): ((input: TInput) => TResult | null) | undefined {
  if (!handler) return undefined;
  return (input) => MISSION_RUNTIME_WORK_BLOCKING_STATUSES.has(input.mission.status) ? null : handler(input);
}
