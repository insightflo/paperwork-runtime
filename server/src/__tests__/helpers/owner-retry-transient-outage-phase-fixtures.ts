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
  workflowDefinitions,
  workflowRuns,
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
}

/** phase 직접 호출용 최소 시드: company/agents/mission + blocked source + 열린 owner action + base dispatch 마커. */
export async function seedPhaseWorld(db: Db, label: string, clockStartMs: number): Promise<ModuleWorld> {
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
  return { companyId, missionId, ownerAgentId, workerAgentId, sourceIssueId, ownerActionIssueId, baseKey };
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

/** [카드 재개 세대 증거] findNewDeadTargetGenerationAfter 가 읽는 failed workflow run —
 *  카드 해결 이후의 새 실패 신호가 있어야 같은 owner action 의 두 번째 카드가 열린다. */
export async function seedFailedWorkflowRun(db: Db, world: ModuleWorld, createdAtMs: number): Promise<void> {
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(workflowDefinitions).values({
    id: workflowId, companyId: world.companyId, name: "episode flow",
    stepsJson: [{ id: "execute", name: "Execute", type: "agent", agentId: world.workerAgentId, dependencies: [] }],
  });
  await db.insert(workflowRuns).values({
    id: workflowRunId, workflowId, companyId: world.companyId, missionId: world.missionId,
    status: "failed", triggeredBy: "test", startedAt: new Date(createdAtMs - 60_000),
    createdAt: new Date(createdAtMs), completedAt: new Date(createdAtMs),
  });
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
    escalationAnchorIssueIds: [{ id: world.ownerActionIssueId, status: "in_progress", title: "phase owner action", identifier: "OA" }],
    oversightIssueId: null,
  };
}
