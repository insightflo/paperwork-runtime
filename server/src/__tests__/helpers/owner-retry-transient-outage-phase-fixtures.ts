// server/src/__tests__/helpers/owner-retry-transient-outage-phase-fixtures.ts
//
// [S2-5 Part A fixtures] owner-retry-transient-outage 모듈 phase 함수를 임베디드 PG 상태 시드로
//   직접 호출하기 위한 최소 시드 헬퍼 — 파일 길이 한도(1000줄)로 본 통합 테스트 파일에서 분리했다.
//   계약은 본체(owner-retry-transient-outage.integration.test.ts)의 Part A describe 참조.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  companies,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";

export type TransientOutagePhaseModule = typeof import("../../services/missions/owner-retry-transient-outage.js");

export interface ModuleWorld {
  companyId: string;
  missionId: string;
  ownerAgentId: string;
  workerAgentId: string;
  sourceIssueId: string;
  ownerActionIssueId: string;
  baseKey: string;
  /** [rework 1] 생산 호출 모양(oversight 앵커) 시드 — null 이면 기존 owner-action 앵커 호출. */
  oversightIssueId: string | null;
}

/** phase 직접 호출용 최소 시드: company/agents/mission + blocked source + 열린 owner action + base dispatch 마커.
 *  withOversight 면 미션 oversight 이슈(생산 감독의 카드 앵커·escalation claim 키 재현)를 함께 심는다. */
export async function seedPhaseWorld(db: Db, label: string, clockStartMs: number, options: { withOversight?: boolean } = {}): Promise<ModuleWorld> {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: `${label} phase world`, status: "active",
    issuePrefix: `PW${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: `${label} owner`, role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: `${label} worker`, role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${label} phase mission`, status: "active" });
  const sourceIssueId = randomUUID();
  const ownerActionIssueId = randomUUID();
  const createdAt = new Date(clockStartMs - 10 * 60 * 60_000);
  await db.insert(issues).values([
    {
      id: sourceIssueId, companyId, missionId, identifier: `${label}-SRC`, title: `${label} source`,
      status: "blocked", assigneeAgentId: workerAgentId, originKind: "workflow_execution",
      createdAt, updatedAt: createdAt,
    },
    {
      id: ownerActionIssueId, companyId, missionId, identifier: `${label}-OA`, title: `${label} owner action`,
      status: "in_progress", assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock",
      originId: sourceIssueId, createdAt, updatedAt: createdAt,
    },
  ]);
  const baseKey = `mission-owner-decision-wakeup:${missionId}:${ownerActionIssueId}:${sourceIssueId}:retry_source_issue`;
  await db.insert(workflowTransitionEvents).values({
    companyId, missionId, issueId: ownerActionIssueId,
    eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery", decision: "retry_source_issue",
    toStatus: "dispatched", reason: "owner_recovery_api", reasonCode: "owner_recovery_api",
    idempotencyKey: baseKey, createdAt: new Date(clockStartMs - 8 * 60 * 60_000),
    payload: { kind: "mission_owner_retry_wakeup", ownerActionIssueId },
  });
  let oversightIssueId: string | null = null;
  if (options.withOversight) {
    oversightIssueId = randomUUID();
    const at = new Date(clockStartMs - 10 * 60 * 60_000);
    await db.insert(issues).values({
      id: oversightIssueId, companyId, missionId, identifier: `${label}-OVERSIGHT`,
      title: `[OVERSIGHT] ${label} mission`, status: "in_progress", assigneeAgentId: ownerAgentId,
      originKind: "mission_main_executor_oversight", originId: null, createdAt: at, updatedAt: at,
    });
  }
  return { companyId, missionId, ownerAgentId, workerAgentId, sourceIssueId, ownerActionIssueId, baseKey, oversightIssueId };
}

/** [rework 1 P1] 미션의 옛 stale_native_run 에스컬레이션 카드 시드 — 생산 claim 이벤트
 *  (mission_owner_dead_target_escalation:<anchor>:stale_native_run:none[...]) + 그 eventId 로 묶은
 *  moi1 카드(resolved/cancelled). baseClaimKey 로 쓸 앵커는 oversight(생산) 또는 owner action(폴백). */
export async function seedStaleNativeRunCard(db: Db, world: ModuleWorld, input: {
  status: "resolved" | "cancelled";
  claimedAtMs: number;
  closedAtMs: number;
  /** 두 번째 옛 카드는 첫 claim 키(idempotency 유니크)와 다른 :after: 세대키로 심는다. */
  claimGeneration?: string;
  /** cancelled 카드는 생산 post-cancel owner turn 게이트를 통과해야 한다 — 터미널 wake로 충족. */
  withPostCancelOwnerTurn?: boolean;
}): Promise<{ cardId: string; claimEventId: string; claimKey: string }> {
  const anchorId = world.oversightIssueId ?? world.ownerActionIssueId;
  const claimKey = [
    "mission_owner_dead_target_escalation", anchorId, "stale_native_run", "none",
    ...(input.claimGeneration ? [":after:" + input.claimGeneration] : []),
  ].join(":");
  const [claim] = await db.insert(workflowTransitionEvents).values({
    companyId: world.companyId, missionId: world.missionId, issueId: anchorId,
    eventType: "mission_owner_dead_target_escalation", layer: "mission_owner_recovery",
    toStatus: "escalated", decision: "escalate", reason: "backstop card", reasonCode: "mission_owner_dead_target_escalation",
    correlationId: anchorId, idempotencyKey: claimKey, createdAt: new Date(input.claimedAtMs),
    payload: { kind: "mission_owner_dead_target_escalation", ownerActionIssueId: anchorId, loopKey: "stale_native_run" },
  }).returning({ id: workflowTransitionEvents.id });
  const closedAt = new Date(input.closedAtMs);
  // [targetSnapshot] 생산 카드와 같은 jsonb 모양 — 모듈 TS 타입에는 없는 확장 필드라 삽입값만 넓힌다.
  type StaleRunCardInsert = Omit<typeof operatorDecisions.$inferInsert, "sourceContext"> & {
    sourceContext: NonNullable<typeof operatorDecisions.$inferInsert["sourceContext"]> & {
      targetSnapshot: { issueId: string };
    };
  };
  const cardValues: StaleRunCardInsert = {
    companyId: world.companyId, requestKey: `moi1:${claim!.id}`, requestHash: randomUUID(),
    interactionType: "single_select", title: "stale native run backstop card",
    sourceType: "mission_owner_human_input", sourceId: claim!.id,
    sourceContext: {
      missionId: world.missionId, workflowId: null, workflowRunId: null, artifactRefs: [],
      targetSnapshot: { issueId: anchorId },
    },
    definition: { options: [], actions: [], selection: null, comment: { mode: "optional", label: null, placeholder: null, maxLength: 500 }, approvedScope: [], forbiddenScope: [] },
    status: input.status,
    result: input.status === "resolved" ? { actionId: "approve", outcome: "approve", selectedOptionIds: [], comment: null } : null,
    resolvedByUserId: input.status === "resolved" ? "test-resolver" : null,
    resolvedAt: input.status === "resolved" ? closedAt : null,
    cancelledAt: input.status === "cancelled" ? closedAt : null,
    requestedByAgentId: world.ownerAgentId, createdAt: new Date(input.claimedAtMs), updatedAt: closedAt,
  };
  const [card] = await db.insert(operatorDecisions).values(cardValues).returning({ id: operatorDecisions.id });
  if (input.withPostCancelOwnerTurn) {
    await db.insert(agentWakeupRequests).values({
      companyId: world.companyId, agentId: world.ownerAgentId, issueId: anchorId, missionId: world.missionId,
      status: "skipped", reason: "post_cancel_owner_turn", source: "automation",
      requestedByActorType: "system", requestedByActorId: "test-suite",
      requestedAt: new Date(input.closedAtMs + 60_000), idempotencyKey: `post-cancel-owner-wake:${card!.id}`,
      payload: { issueId: anchorId, missionId: world.missionId },
    });
  }
  return { cardId: card!.id, claimEventId: claim!.id, claimKey };
}

/** [pending-wake 규약 테스트] source 위의 wake 행 시드 — queued(발사 전)·claimed(발사 후 잔행)·
 *  queued+terminal run(run 정산 지연 잔행)을 구분해 두는 계약을 직접 단언한다. */
export async function seedSourceWake(db: Db, world: ModuleWorld, input: {
  status: "queued" | "claimed";
  reason: string;
  runId?: string | null;
  requestedAtMs: number;
}): Promise<void> {
  await db.insert(agentWakeupRequests).values({
    companyId: world.companyId, agentId: world.workerAgentId, issueId: world.sourceIssueId,
    missionId: world.missionId, status: input.status, reason: input.reason, source: "automation",
    requestedByActorType: "system", requestedByActorId: "test-suite",
    requestedAt: new Date(input.requestedAtMs), runId: input.runId ?? null,
    idempotencyKey: `wake-${world.baseKey}-${randomUUID()}`,
    payload: { issueId: world.sourceIssueId, missionId: world.missionId },
  });
}

/** source 위의 최신 실패 run 시드(provider_rate_limited 는 typed transient classifier 가 잡는다). */
export async function seedFailedRun(db: Db, world: ModuleWorld, input: {
  errorText: string; errorCode: string; createdAtMs: number;
}): Promise<string> {
  const [row] = await db.insert(heartbeatRuns).values({
    companyId: world.companyId, agentId: world.workerAgentId, issueId: world.sourceIssueId,
    status: "failed", error: input.errorText, errorCode: input.errorCode, exitCode: 1,
    startedAt: new Date(input.createdAtMs - 60_000),
    createdAt: new Date(input.createdAtMs), finishedAt: new Date(input.createdAtMs),
    updatedAt: new Date(input.createdAtMs),
  }).returning({ id: heartbeatRuns.id });
  return row!.id;
}

/** [lead reading 2] 소스 위의 최신 run 이 실패 아님(성공/취소)인 상태 시드 — 실패보다 나중에 끝난 run. */
export async function seedNonFailedRun(db: Db, world: ModuleWorld, input: {
  status: string; createdAtMs: number;
}): Promise<string> {
  const [row] = await db.insert(heartbeatRuns).values({
    companyId: world.companyId, agentId: world.workerAgentId, issueId: world.sourceIssueId,
    status: input.status, error: null, errorCode: null, exitCode: null,
    startedAt: new Date(input.createdAtMs - 60_000),
    createdAt: new Date(input.createdAtMs), finishedAt: new Date(input.createdAtMs),
    updatedAt: new Date(input.createdAtMs),
  }).returning({ id: heartbeatRuns.id });
  return row!.id;
}

export async function seedGenerationMarker(db: Db, world: ModuleWorld, generation: number, toStatus: string | null, createdAtMs: number, payload: Record<string, unknown> = {}): Promise<void> {
  await db.insert(workflowTransitionEvents).values({
    companyId: world.companyId, missionId: world.missionId, issueId: world.ownerActionIssueId,
    eventType: "mission_owner_retry_wakeup", layer: "mission_owner_recovery", decision: "retry_source_issue",
    toStatus, reason: "owner_recovery_api", reasonCode: "owner_recovery_api",
    idempotencyKey: `${world.baseKey}:gen${generation}`,
    createdAt: new Date(createdAtMs),
    payload: { kind: "mission_owner_retry_wakeup", ownerActionIssueId: world.ownerActionIssueId, generation, ...payload },
  }).onConflictDoNothing();
}

export async function phaseInput(db: Db, world: ModuleWorld, overrides: {
  now: Date; dispatch: ((input: import("../../services/missions/owner-retry-transient-outage.js").OwnerTransientOutageDispatchInput) => Promise<unknown>) | null;
  sourceRuns?: Array<Record<string, unknown>>;
}) {
  const runs = overrides.sourceRuns ?? await db.select({
    id: heartbeatRuns.id, issueId: heartbeatRuns.issueId, status: heartbeatRuns.status, error: heartbeatRuns.error,
    errorCode: heartbeatRuns.errorCode, exitCode: heartbeatRuns.exitCode,
    finishedAt: heartbeatRuns.finishedAt, createdAt: heartbeatRuns.createdAt,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, world.companyId), eq(heartbeatRuns.issueId, world.sourceIssueId),
  ));
  // [전체 행 전달] 생산 감독 분기와 같은 모양 — mission/owner action/source 이슈 전체 행을 넘긴다.
  const [missionRow] = await db.select().from(missions).where(eq(missions.id, world.missionId));
  const [ownerActionRow] = await db.select().from(issues).where(eq(issues.id, world.ownerActionIssueId));
  const [sourceRow] = await db.select().from(issues).where(eq(issues.id, world.sourceIssueId));
  const [oversightRow] = world.oversightIssueId
    ? await db.select().from(issues).where(eq(issues.id, world.oversightIssueId))
    : [null];
  // [rework 1] oversight 가 있으면 생산 호출 모양 그대로: 앵커 첫 비종결 = oversight, claim 은
  //   (oversight, stale_native_run, source none) — backstop 과 같은 조합.
  return {
    db,
    mission: missionRow!,
    ownerActionIssue: ownerActionRow!,
    sourceIssue: sourceRow!,
    sourceLabel: "phase-SRC",
    targetAgentId: world.workerAgentId,
    sourceRuns: runs,
    sourceHasActiveHeartbeat: false,
    idempotencyKey: world.baseKey,
    now: overrides.now,
    dispatch: overrides.dispatch,
    escalationAnchorIssueIds: oversightRow
      ? [oversightRow, ownerActionRow!]
      : [{ id: world.ownerActionIssueId, status: "in_progress", title: "phase owner action", identifier: "OA" }],
    oversightIssueId: world.oversightIssueId,
  };
}
