/**
 * Workflow Store
 *
 * Database access layer for workflow definitions and runs.
 * Replaces PluginContext.entities with direct Drizzle ORM queries.
 */

import type { Db } from "@paperwork/db";
import { workflowDefinitions, workflowDefinitionRevisions, workflowRunSlots, workflowRuns, workflowStepRuns, issues } from "@paperwork/db";
import { eq, and, desc, sql, inArray, is } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { HttpError } from "../../errors.js";
import { isRunReopenGuardEnabled, isRunRecoveryServiceEnabled, RUN_REOPEN_RESUMABLE_STATUSES, RUN_REOPEN_TERMINAL_STATUSES } from "./run-reopen-guard-flag.js";
import { latestTerminalDecision, recoverTerminalRun } from "./run-recovery-authority.js";
import { archiveWorkflowDefinitionWithGuard } from "./workflow-definition-delete-guard.js";
import type {
  WorkflowDefinition, WorkflowDefinitionUpdateResult, WorkflowRun, WorkflowRunInput, WorkflowRunSlot, WorkflowStepRun, WorkflowStepExecutionContract,
  CreateWorkflowDefinitionInput, CreateWorkflowRunInput,
} from "./types.js";
import { isDynamicOwnerPlanWorkflowDefinition, normalizeWorkflowStepsForExecution } from "./execution-steps.js";
import type { WorkflowExecutionMode, WorkflowStep } from "./dag-engine.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { createWorkflowRunWithDefinition } from "./workflow-run-create.js";
import { stepTimeoutSignalsFromStep } from "../heartbeat-stability.js";
import { mapWorkflowDefinitionValidationError, validateWorkflowDefinitionSteps } from './definition-step-validation.js';
import { validateWorkflowDefinitionStepsWithNodeFallback } from './workflow-core-client-s8c.js';
import {
  recordWorkflowDefinitionRevision,
  type WorkflowDefinitionRevisionActor,
} from "./definition-revisions.js";
import { applyComplexityAutoSplitExpansion } from "../missions/complexity-auto-split.js";
import { resolveWorkflowRunListPage, type WorkflowRunListFilters } from "./workflow-run-list-pagination.js";

/** [S8/F4] strict Rust SSOT 전환 후에도 tx 내 스폰 창은 최소화한다 — semantic validator 오류는 저장 경계의 4xx 계약으로 번역한다. */
async function validateWorkflowDefinitionStepsForDb(
  db: Db,
  steps: Parameters<typeof validateWorkflowDefinitionSteps>[0],
): Promise<void> {
  try {
    if (is(db, PgTransaction)) {
      validateWorkflowDefinitionSteps(steps);
      return;
    }
    await validateWorkflowDefinitionStepsWithNodeFallback(steps);
  } catch (error) {
    throw mapWorkflowDefinitionValidationError(error, steps);
  }
}

function inferWorkflowExecutionMode(name: string, steps: WorkflowStep[]): WorkflowExecutionMode {
  return isDynamicOwnerPlanWorkflowDefinition({ name, steps }) ? "dynamic_owner_plan" : "static_dag";
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function normalizeMetadata(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function normalizeRunInputs(value: unknown): WorkflowRunInput[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is WorkflowRunInput =>
    item !== null && typeof item === "object" && typeof (item as { key?: unknown }).key === "string" && (item as { key: string }).key.length > 0);
}

function mapWorkflowDefinition(def: typeof workflowDefinitions.$inferSelect): WorkflowDefinition {
  const steps = normalizeWorkflowStepsForExecution(def.stepsJson);
  return {
    id: def.id,
    companyId: def.companyId,
    name: def.name,
    description: def.description,
    status: def.status,
    steps,
    schedule: def.schedule,
    timezone: def.timezone,
    deadlineTime: def.deadlineTime,
    lastScheduledRunAt: def.lastScheduledRunAt,
    lastScheduleError: def.lastScheduleError,
    lastScheduleErrorAt: def.lastScheduleErrorAt,
    timeoutMinutes: def.timeoutMinutes,
    maxDailyRuns: def.maxDailyRuns,
    maxConcurrentRuns: def.maxConcurrentRuns,
    triggerLabels: normalizeStringArray(def.triggerLabels),
    labelIds: normalizeStringArray(def.labelIds),
    projectId: def.projectId,
    goalId: def.goalId,
    createParentIssuePolicy: def.createParentIssuePolicy,
    executionMode: def.executionMode ?? inferWorkflowExecutionMode(def.name, steps),
    dynamicPlanBootstrapOnly: def.dynamicPlanBootstrapOnly,
    runInputs: normalizeRunInputs(def.runInputs),
    source: def.source ?? "native",
    sourceKind: def.sourceKind ?? "workflow",
    legacyPluginEntityId: def.legacyPluginEntityId,
    legacyMetadata: normalizeMetadata(def.legacyMetadata),
    createdAt: def.createdAt,
    updatedAt: def.updatedAt,
  };
}

function mapWorkflowRun(run: typeof workflowRuns.$inferSelect): WorkflowRun {
  return {
    id: run.id,
    workflowId: run.workflowId,
    companyId: run.companyId,
    missionId: run.missionId,
    status: run.status,
    originalStatus: run.originalStatus,
    triggeredBy: run.triggeredBy,
    triggerSource: run.triggerSource,
    runDate: run.runDate,
    runNumber: run.runNumber,
    runLabel: run.runLabel,
    parentIssueId: run.parentIssueId,
    parentRunId: run.parentRunId,
    parentStepRunId: run.parentStepRunId,
    rootRunId: run.rootRunId,
    scheduledSlotId: run.scheduledSlotId,
    legacyPluginRunEntityId: run.legacyPluginRunEntityId,
    metadata: normalizeMetadata(run.metadata),
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    createdAt: run.createdAt,
  };
}

function mapWorkflowStepRun(sr: typeof workflowStepRuns.$inferSelect): WorkflowStepRun {
  return {
    id: sr.id,
    workflowRunId: sr.workflowRunId,
    stepId: sr.stepId,
    issueId: sr.issueId,
    status: sr.status,
    originalStatus: sr.originalStatus,
    agentName: sr.agentName,
    retryCount: sr.retryCount,
    sessionId: sr.sessionId,
    lastDispatchAttemptAt: sr.lastDispatchAttemptAt,
    lastDispatchAcceptedAt: sr.lastDispatchAcceptedAt,
    lastDispatchErrorAt: sr.lastDispatchErrorAt,
    lastDispatchErrorSummary: sr.lastDispatchErrorSummary,
    lastDispatchRequestId: sr.lastDispatchRequestId,
    legacyPluginStepEntityId: sr.legacyPluginStepEntityId,
    metadata: normalizeMetadata(sr.metadata),
    startedAt: sr.startedAt,
    completedAt: sr.completedAt,
  };
}

function mapWorkflowRunSlot(slot: typeof workflowRunSlots.$inferSelect): WorkflowRunSlot {
  return {
    id: slot.id,
    workflowDefinitionId: slot.workflowDefinitionId,
    companyId: slot.companyId,
    triggerSource: slot.triggerSource,
    scheduledAt: slot.scheduledAt,
    runDate: slot.runDate,
    timezone: slot.timezone,
    claimedAt: slot.claimedAt,
    status: slot.status,
    metadata: normalizeMetadata(slot.metadata),
  };
}

/** [S7-1 결정 9] 행위자는 선택 인자로 패치와 분리한다(패치에 행위자를 섞지 않는다). */
export interface WorkflowDefinitionWriteOptions {
  actor?: WorkflowDefinitionRevisionActor;
  /**
   * [S7-1b] 호출자가 편집을 시작한 뷰의 최신 개정 id(리비전이 하나도 없는 정의면 null).
   * undefined 면 검사를 건너뛴다 — 필드 없는 기존 호출자(에이전트·스크립트)는 오늘과 동일하게
   * 마지막 쓰기가 이긴다. 설정되면 updateWorkflowDefinition 이 정의 행 잠금을 얻은 뒤·쓰기 전에
   * 같은 회사·같은 정의 스코프의 최고 number 개정 id 와 비교해 다르면 아무것도 쓰지 않고
   * 409 details.code "workflow_definition_update_outdated_view" 로 거부한다. 생성 경로는
   * 이 값을 읽지 않는다.
   */
  expectedLatestRevisionId?: string | null;
  /**
   * [S7-1 stage C1 — 내부 전용] restoreWorkflowDefinitionRevision(definition-revision-restore.ts)
   * 만 설정한다. 라우트는 actor 만 만들므로 요청 본문에서 결코 도달하지 않는다. 설정되면 이 쓰기는
   * 편집이 아니라 복원이다: steps 저장 정규화(자동 분할·진단 스탬프)를 건너뛰고 리비전의 원본
   * steps 를 그대로 저장하며, 개정 행은 source=restore + restored_from_revision_id 로 남긴다.
   * 검증은 일반 편집과 동일하게 engine 이 정규화해 넘긴 patch.steps 로 실행된다. 생성 경로
   * (createWorkflowDefinition)은 이 값을 읽지 않는다.
   */
  internalRestore?: {
    /** 리비전 스냅싯의 원본 steps — 그대로 steps_json 에 저장한다. */
    steps: unknown[];
    /** 복원 근거 리비전 행 id(source=restore 행의 restored_from_revision_id). */
    restoredFromRevisionId: string;
  };
}

/** Create a definition; validate QA policy and tool references before writing. */
export async function createWorkflowDefinition(
  db: Db,
  input: CreateWorkflowDefinitionInput,
  options?: WorkflowDefinitionWriteOptions,
): Promise<WorkflowDefinition> {
  const steps = applyComplexityAutoSplitExpansion({ units: input.steps as unknown as Record<string, unknown>[], steps: input.steps, copiedStepIds: input.copiedStepIds }).steps;
  await validateWorkflowDefinitionStepsForDb(db, steps);
  const id = crypto.randomUUID();
  const now = new Date();
  const executionMode = input.executionMode ?? inferWorkflowExecutionMode(input.name, steps);

  const insertAndRecordRevision = async (writer: Db): Promise<WorkflowDefinition> => {
    await writer.insert(workflowDefinitions).values({
      id,
      companyId: input.companyId,
      name: input.name,
      description: input.description ?? null,
      status: input.status ?? "active",
      stepsJson: steps,
      schedule: input.schedule ?? null,
      timezone: input.timezone ?? null,
      deadlineTime: input.deadlineTime ?? null,
      timeoutMinutes: input.timeoutMinutes ?? null,
      maxDailyRuns: input.maxDailyRuns ?? null,
      maxConcurrentRuns: input.maxConcurrentRuns ?? null,
      triggerLabels: input.triggerLabels ?? [],
      labelIds: input.labelIds ?? [],
      projectId: input.projectId ?? null,
      goalId: input.goalId ?? null,
      missionId: input.missionId ?? null,
      definitionHash: input.definitionHash ?? null,
      createParentIssuePolicy: input.createParentIssuePolicy ?? null,
      executionMode,
      dynamicPlanBootstrapOnly: input.dynamicPlanBootstrapOnly ?? false,
      runInputs: input.runInputs ?? [],
      source: input.source ?? "native",
      sourceKind: input.sourceKind ?? "workflow",
      legacyPluginEntityId: input.legacyPluginEntityId ?? null,
      legacyMetadata: input.legacyMetadata ?? {},
      createdAt: now,
      updatedAt: now,
    });
    // [S7-1 결정 1·2] 개정 기록은 생성과 같은 트랜잭션에서. 호출자가 트랜잭션을 넘기면 그대로 쓴다.
    const [row] = await writer.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, id)).limit(1);
    if (row) {
      await recordWorkflowDefinitionRevision(writer, {
        source: "create",
        beforeRow: null,
        afterRow: row,
        actor: options?.actor,
      });
      return mapWorkflowDefinition(row);
    }
    return null as unknown as WorkflowDefinition;
  };

  if (is(db, PgTransaction)) {
    return insertAndRecordRevision(db);
  }
  return db.transaction((tx) => insertAndRecordRevision(tx as unknown as Db));
}

/**
 * Get a workflow definition by ID.
 */
export async function getWorkflowDefinitionById(
  db: Db,
  id: string,
): Promise<WorkflowDefinition | null> {
  const result = await db
    .select()
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.id, id))
    .limit(1);

  if (!result[0]) return null;
  return mapWorkflowDefinition(result[0]);
}

/**
 * List workflow definitions for a company.
 */
export async function listWorkflowDefinitions(
  db: Db,
  companyId: string,
): Promise<WorkflowDefinition[]> {
  const results = await db
    .select()
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.companyId, companyId))
    .orderBy(desc(workflowDefinitions.createdAt));

  return results.map(mapWorkflowDefinition);
}

/**
 * [S7-1b] 이 회사·이 정의 스코프의 최고 number 개정 id(리비전이 하나도 없으면 null).
 * 반드시 정의 행 잠금(for no key update)을 쥔 같은 트랜잭션 안에서 호출한다 — 모든 개정 기록
 * 경로(편집·보관·복원)는 정의 행을 먼저 잠그므로, 잠금 안에서는 이 읽기와 쓰기 사이에 다른
 * 기록자가 끼어들 수 없다. 회사·정의 스코프는 잠긴 행에서 온다(호출자 입력이 아니다) — 그래서
 * 다른 회사·다른 정의의 리비전 id 는 결코 일치할 수 없다.
 */
async function selectLatestRevisionId(
  writer: Db,
  companyId: string,
  workflowDefinitionId: string,
): Promise<string | null> {
  const [row] = await writer
    .select({ id: workflowDefinitionRevisions.id })
    .from(workflowDefinitionRevisions)
    .where(
      and(
        eq(workflowDefinitionRevisions.companyId, companyId),
        eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId),
      ),
    )
    .orderBy(desc(workflowDefinitionRevisions.number))
    .limit(1);
  return row?.id ?? null;
}

/** [S7-1b] 오래된 뷰에서 온 저장의 기계 판별 코드 — 문구가 아닌 details.code 로만 판별한다(U1 관례). */
const UPDATE_OUTDATED_VIEW_CODE = "workflow_definition_update_outdated_view";

/** Update a workflow definition. */
export async function updateWorkflowDefinition(
  db: Db,
  id: string,
  updates: Partial<Omit<WorkflowDefinition, "id" | "createdAt" | "updatedAt">>,
  options?: WorkflowDefinitionWriteOptions,
): Promise<WorkflowDefinitionUpdateResult | null> {
  // [S7-1 stage C1] 복원 쓰기는 리비전의 원본 steps 를 그대로 저장한다 — 저장 정규화(자동 분할·
  //   진단 스탬프)를 건너뛴다. 검증 대상은 여전히 engine 이 정규화해 넘긴 steps(일반 편집과 동일).
  const internalRestore = options?.internalRestore;
  const steps = updates.steps
    ? (internalRestore
      ? updates.steps
      : applyComplexityAutoSplitExpansion({ units: updates.steps as unknown as Record<string, unknown>[], steps: updates.steps }).steps)
    : undefined;
  await validateWorkflowDefinitionStepsForDb(db, steps);
  const { steps: _rawSteps, ...rest } = updates;
  const patch: Partial<typeof workflowDefinitions.$inferInsert> = { updatedAt: new Date() };
  for (const [key, value] of Object.entries(rest) as [keyof typeof rest, unknown][]) {
    if (value !== undefined) {
      (patch as Record<string, unknown>)[key as string] = value;
    }
  }
  if (internalRestore && updates.steps) {
    // [S7-1 stage C1] 복원: 리비전의 원본 steps 를 그대로 쓴다(분할·스탬프 없음).
    patch.stepsJson = internalRestore.steps;
  } else if (steps) {
    patch.stepsJson = steps;
  }

  // [S7-1 결정 7] 같은 트랜잭션에서: 정의 행을 for no key update 로 잠그고 → 변경 전 상태를 읽고 →
  // 쓰고 → 최고 number+1 로 개정을 삽입한다. 호출자가 트랜잭션을 넘기면 그대로 쓴다.
  const updateAndRecordRevision = async (writer: Db): Promise<WorkflowDefinitionUpdateResult | null> => {
    const [beforeRow] = await writer
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, id))
      .for("no key update");
    if (!beforeRow) return null;

    // [S7-1b] 잠금 안·쓰기 전: 호출자가 본 최신 개정이 지금도 최고 number 인지 확인한다(복원의
    //   [결정 6] 과 같은 자리). 잠금 없이 미리 읽으면 경쟁이 되살아난다 — 반드시 여기서 비교한다.
    //   회사·정의 스코프는 잠긴 행에서 온다. 기대값이 null 이면 "리비전 없는 정의"를 뜻한다.
    const previousLatestRevisionId = await selectLatestRevisionId(writer, beforeRow.companyId, beforeRow.id);
    if (
      options?.expectedLatestRevisionId !== undefined
      && options.expectedLatestRevisionId !== previousLatestRevisionId
    ) {
      throw new HttpError(
        409,
        "workflow_definition_update_outdated_view: the expected latest revision is not the current highest one",
        { code: UPDATE_OUTDATED_VIEW_CODE },
      );
    }

    await writer
      .update(workflowDefinitions)
      .set(patch)
      .where(eq(workflowDefinitions.id, id));

    const [afterRow] = await writer
      .select()
      .from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, id))
      .limit(1);
    if (!afterRow) return null;

    await recordWorkflowDefinitionRevision(writer, {
      source: internalRestore ? "restore" : "update",
      beforeRow,
      afterRow,
      actor: options?.actor,
      restoredFromRevisionId: internalRestore?.restoredFromRevisionId,
    });

    // [S7-1b] 같은 트랜잭션 안·커밋 전에 쓰기 뒤의 최신을 다시 읽는다(무변경 저장은 개정 행이
    //   없어 그대로). 커밋 뒤 재읽기 금지 — 다른 사람의 쓰기를 제 것으로 오인할 수 있다(계획 4번).
    const latestRevisionId = await selectLatestRevisionId(writer, afterRow.companyId, afterRow.id);
    return { ...mapWorkflowDefinition(afterRow), latestRevisionId, previousLatestRevisionId };
  };

  if (is(db, PgTransaction)) {
    return updateAndRecordRevision(db);
  }
  return db.transaction((tx) => updateAndRecordRevision(tx as unknown as Db));
}

/**
 * [descope D6] 정의 보관(공개 DELETE 는 archive-only). 잠금/활성 invocation 재검사/typed 409
 * 구조는 workflow-definition-delete-guard.ts 의 bounded 헬퍼로 위임한다(설계 §5).
 * [S7-1 결정 9] 행위자는 선택 인자로 가드에 그대로 전달한다(stage B2).
 */
export async function deleteWorkflowDefinition(
  db: Db,
  id: string,
  options?: WorkflowDefinitionWriteOptions,
): Promise<boolean> {
  return await archiveWorkflowDefinitionWithGuard(db, id, options);
}

/**
 * Create a new workflow run.
 *
 * 실행은 새 run INSERT 와 불변 실행정의 스냅샷 캡처를 원자적으로 수행하는
 * createWorkflowRunWithDefinition 에 위임한다(Task5a1). snapshot 없는 새 run 은 없다.
 */
export async function createWorkflowRun(
  db: Db,
  input: CreateWorkflowRunInput,
): Promise<WorkflowRun> {
  return mapWorkflowRun(await createWorkflowRunWithDefinition(db, input));
}

export async function claimWorkflowRunSlot(
  db: Db,
  input: {
    workflowDefinitionId: string;
    companyId: string;
    scheduledAt: Date;
    triggerSource?: string;
    runDate?: string | null;
    timezone?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<WorkflowRunSlot | null> {
  const triggerSource = input.triggerSource ?? "schedule";
  const [slot] = await db
    .insert(workflowRunSlots)
    .values({
      workflowDefinitionId: input.workflowDefinitionId,
      companyId: input.companyId,
      triggerSource,
      scheduledAt: input.scheduledAt,
      runDate: input.runDate ?? null,
      timezone: input.timezone ?? null,
      metadata: input.metadata ?? {},
    })
    .onConflictDoNothing({
      target: [
        workflowRunSlots.workflowDefinitionId,
        workflowRunSlots.triggerSource,
        workflowRunSlots.scheduledAt,
      ],
    })
    .returning();

  return slot ? mapWorkflowRunSlot(slot) : null;
}

export async function recordWorkflowScheduleClaimed(
  db: Db,
  input: { workflowDefinitionId: string; scheduledAt: Date },
): Promise<void> {
  await db
    .update(workflowDefinitions)
    .set({
      lastScheduledRunAt: input.scheduledAt,
      lastScheduleError: null,
      lastScheduleErrorAt: null,
      updatedAt: new Date(),
    })
    .where(eq(workflowDefinitions.id, input.workflowDefinitionId));
}

export async function recordWorkflowScheduleFailure(
  db: Db,
  input: { workflowDefinitionId: string; error: string; failedAt?: Date },
): Promise<void> {
  await db
    .update(workflowDefinitions)
    .set({
      lastScheduleError: input.error,
      lastScheduleErrorAt: input.failedAt ?? new Date(),
      updatedAt: new Date(),
    })
    .where(eq(workflowDefinitions.id, input.workflowDefinitionId));
}

export async function markWorkflowRunSlotFailed(
  db: Db,
  slotId: string,
  input: { error: string; metadata?: Record<string, unknown> },
): Promise<WorkflowRunSlot | null> {
  const [slot] = await db
    .update(workflowRunSlots)
    .set({
      status: "failed",
      metadata: {
        ...(input.metadata ?? {}),
        triggerError: input.error,
        triggerFailedAt: new Date().toISOString(),
      },
    })
    .where(eq(workflowRunSlots.id, slotId))
    .returning();

  return slot ? mapWorkflowRunSlot(slot) : null;
}

/**
 * Get a workflow run by ID.
 */
export async function getWorkflowRunById(
  db: Db,
  id: string,
): Promise<WorkflowRun | null> {
  const result = await db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, id))
    .limit(1);

  if (!result[0]) return null;
  return mapWorkflowRun(result[0]);
}

/**
 * List workflow runs for a company or workflow.
 * Bounded: LIMIT/OFFSET (defaults 200/0) with a deterministic (createdAt desc, id desc) order.
 */
export async function listWorkflowRuns(
  db: Db,
  filters: WorkflowRunListFilters,
): Promise<WorkflowRun[]> {
  const conditions = [];
  if (filters.companyId) conditions.push(eq(workflowRuns.companyId, filters.companyId));
  if (filters.workflowId) conditions.push(eq(workflowRuns.workflowId, filters.workflowId));
  if (filters.missionId) conditions.push(eq(workflowRuns.missionId, filters.missionId));
  const page = resolveWorkflowRunListPage(filters);

  const results = await db
    .select()
    .from(workflowRuns)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(page.limit)
    .offset(page.offset);
  return results.map(mapWorkflowRun);
}

/**
 * List workflow step runs for a workflow run.
 */
export async function listWorkflowStepRuns(
  db: Db,
  workflowRunId: string,
): Promise<WorkflowStepRun[]> {
  const results = await db
    .select()
    .from(workflowStepRuns)
    .where(eq(workflowStepRuns.workflowRunId, workflowRunId));

  return results.map(mapWorkflowStepRun);
}

export async function getWorkflowStepExecutionContractForIssue(
  db: Db,
  issueId: string,
): Promise<WorkflowStepExecutionContract | null> {
  const result = await db
    .select({ stepRun: workflowStepRuns, run: workflowRuns, definition: workflowDefinitions })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .innerJoin(workflowDefinitions, eq(workflowRuns.workflowId, workflowDefinitions.id))
    .where(eq(workflowStepRuns.issueId, issueId))
    .limit(1);

  const row = result[0];
  if (!row) return null;

  // [Task5a2a] 캡처 실행정의 기준 계약 — live 정의 편집 후에도 이름/tool/args/kb/timeout 불변. CRUD/list 의 current 정규화(mapWorkflowDefinition)는 유지.
  const step = (await loadExecutionDefinition(db, row.run.id, { requireHistorical: false })).steps.find((candidate) => candidate.id === row.stepRun.stepId);
  const toolNames = Array.isArray(step?.toolNames)
    ? step.toolNames.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const timeoutSignals = step
    ? stepTimeoutSignalsFromStep(step)
    : { stepTimeoutSeconds: 0, isQaStep: false };

  return {
    workflowRunId: row.run.id,
    workflowId: row.run.workflowId,
    missionId: row.run.missionId,
    stepId: row.stepRun.stepId,
    stepRunId: row.stepRun.id,
    stepName: step?.name ?? row.stepRun.stepId,
    toolNames,
    toolArgs: (step as { toolArgs?: unknown } | undefined)?.toolArgs ?? {},
    knowledgeBaseIds: Array.isArray(step?.knowledgeBaseIds)
      ? step.knowledgeBaseIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      : [],
    stepTimeoutSeconds: timeoutSignals.stepTimeoutSeconds,
    isQaStep: timeoutSignals.isQaStep,
  };
}

/**
 * Update workflow run status.
 */
export async function updateWorkflowRunStatus(
  db: Db,
  id: string,
  status: WorkflowRun["status"],
): Promise<void> {
  const updates: Partial<typeof workflowRuns.$inferInsert> = { status };
  if (status === "completed" || status === "failed" || status === "cancelled") {
    updates.completedAt = new Date();
  }
  if (status === "running") {
    updates.startedAt = new Date();
  }

  await db
    .update(workflowRuns)
    .set(updates)
    .where(eq(workflowRuns.id, id));
}

/**
 * [run-reopen-guard v1] 재개 허용 집합 밖 종결 상태(cancelled·completed·aborted·timed-out).
 *   failed 는 공식 재개 대상이므로 제외된다.
 */
const isReviveBlockedTerminal = (status: string): boolean =>
  RUN_REOPEN_TERMINAL_STATUSES.has(status) && status !== "failed";

/**
 * Resume a workflow run through the native server DAG engine.
 *
 */
export async function resumeWorkflowRun(db: Db, id: string, companyId: string): Promise<WorkflowRun | null> {
  return db.transaction(async (tx) => {
    await lockUnreplacedRun(tx as unknown as Db, id, companyId);
    return resumeUnreplacedWorkflowRun(tx as unknown as Db, id, companyId);
  });
}
async function resumeUnreplacedWorkflowRun(db: Db, id: string, companyId: string): Promise<WorkflowRun | null> {
  const scope = and(eq(workflowRuns.id, id), eq(workflowRuns.companyId, companyId));
  if (!(await isRunReopenGuardEnabled(db))) {
    const [run] = await db
      .update(workflowRuns)
      .set({
        status: "running",
        startedAt: new Date(),
        completedAt: null,
      })
      .where(scope)
      .returning();

    return run ? mapWorkflowRun(run) : null;
  }

  // 사전 분류 — 거절 판정은 어떤 쓰기보다 앞선다(부작용 0).
  const [current] = await db
    .select({ status: workflowRuns.status, dispatchAuthorityVersion: workflowRuns.dispatchAuthorityVersion })
    .from(workflowRuns)
    .where(scope)
    .limit(1);
  if (!current) return null;
  if (isReviveBlockedTerminal(current.status)) {
    throw new HttpError(
      409,
      `workflow_run_resume_not_allowed: terminal status ${current.status}`,
    );
  }

  // [run-recovery-service v1 — PR-2b] 결정이 기록된 failed 종결은 공식 복구(1회 소비·버전
  // 검증)로만 되살린다. 결정 없는 failed(경계 이전 레거시)는 기존 CAS+범프 경로를 유지한다.
  if (current.status === "failed" && (await isRunRecoveryServiceEnabled(db))) {
    const latestDecision = await latestTerminalDecision(db, id, companyId);
    if (latestDecision && latestDecision.decidedAuthorityVersion === current.dispatchAuthorityVersion) {
      const recovery = await recoverTerminalRun(db, {
        runId: id,
        companyId,
        expectedAuthorityVersion: current.dispatchAuthorityVersion,
        expectedDecision: latestDecision.decision,
        recoveryKind: "manual_resume",
        requestedBy: "board",
        now: new Date(),
      });
      if (recovery.kind === "recovered") {
        const [recovered] = await db.select().from(workflowRuns).where(scope).limit(1);
        return recovered ? mapWorkflowRun(recovered) : null;
      }
      if (recovery.kind === "stale_authority") {
        throw new HttpError(409, `workflow_run_resume_stale_authority: current version ${recovery.currentAuthorityVersion}`);
      }
      // [봇 지적 교정] 결정값 불일치는 버전 문제가 아니다 — 운영자 오진을 피하게 별도 코드로.
      if (recovery.kind === "decision_mismatch") {
        throw new HttpError(409, `workflow_run_resume_decision_mismatch: recorded decision ${recovery.existingDecision}`);
      }
      throw new HttpError(409, `workflow_run_resume_denied: ${recovery.kind}`);
    }
  }

  const [run] = await db
    .update(workflowRuns)
    .set({
      status: "running",
      startedAt: new Date(),
      completedAt: null,
      dispatchAuthorityVersion: sql`${workflowRuns.dispatchAuthorityVersion} + 1`,
    })
    .where(and(scope, inArray(workflowRuns.status, [...RUN_REOPEN_RESUMABLE_STATUSES])))
    .returning();
  if (run) return mapWorkflowRun(run);

  // 경합 — CAS 가 빈 반환했다. 내구 행을 재조회해 분기한다(추측 없이 관측 사실만).
  const [raced] = await db
    .select({ status: workflowRuns.status })
    .from(workflowRuns)
    .where(scope)
    .limit(1);
  if (!raced) return null;
  if (isReviveBlockedTerminal(raced.status)) {
    throw new HttpError(
      409,
      `workflow_run_resume_not_allowed: terminal status ${raced.status}`,
    );
  }
  // [봇 지적 교정] 허용 집합 밖 비종결(pending 등)은 재시도해도 같은 결과다 — 결정적 거부로
  //   분류해 무의미한 재시도 루프를 유도하지 않는다.
  if (!RUN_REOPEN_RESUMABLE_STATUSES.includes(raced.status)) {
    throw new HttpError(
      409,
      `workflow_run_resume_not_allowed: status ${raced.status} is not resumable`,
    );
  }
  throw new HttpError(409, "workflow_run_resume_conflict");
}
import { lockUnreplacedRun } from "./run-replacement-guard.js";
