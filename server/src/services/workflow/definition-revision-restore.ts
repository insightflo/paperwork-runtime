// server/src/services/workflow/definition-revision-restore.ts
//
// [파일 목적] 워크플로 정의 개정 복원(S7-1 stage C1). 하나의 트랜잭션 안에서 정의 행을 회사
//   스코프로 잠그고(결정 7), 호출자가 본 최신 리비전이 지금도 최고 number 인지 검사하고(결정 6),
//   대상 리비전의 마스킹된 스냅싯을 live 값과 병합해(결정 5) 패치로 만들어 일반 편집 경로
//   (workflowService.updateDefinition)와 같은 검증을 통과시키고, 리비전의 원본 steps 를 그대로
//   저장한 뒤 source=restore + restored_from_revision_id 행을 남긴다.
// [계약] 거부는 아무것도 쓰지 않는다(트랜잭션 롤백). 이미 시작된 run 은 건드리지 않는다 — run 은
//   생성 시 캡처한 workflow_run_definitions 스냅싯을 읽는다. 권한 게이트는 authorizeSteps 콜백
//   (C2 라우트가 QA 정책 board-only 검사를 싣는다)로 주입받고, 콜백은 마스킹되지 않은 복원 steps
//   를 본다. steps 원본 저장은 workflow-store 의 internalRestore 내부 옵션으로 전달되며 이 함수
//   외의 호출자는 그 값을 설정하지 않는다(라우트는 actor 만 만든다). 반환값은 [C1b] 정의와 쓴
//   개정 행 요약(number·복원 근거 리비전 id 와 그 number·변경 키, 값 없음)이고 무변경이면 행
//   요약이 null 이다 — 행은 커밋 뒤가 아니라 이 트랜잭션 안에서 다시 읽는다.

import { and, desc, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { goals, missions, projects, workflowDefinitionRevisions, workflowDefinitions } from "@paperwork/db";
import { HttpError } from "../../errors.js";
import { workflowService } from "./engine.js";
import {
  buildWorkflowDefinitionSnapshot,
  getWorkflowDefinitionRevision,
  isWorkflowDefinitionRevisionRecordable,
  mergeMaskedWorkflowDefinitionSnapshot,
  type WorkflowDefinitionRevisionActor,
  type WorkflowDefinitionSnapshot,
} from "./definition-revisions.js";
import type { WorkflowDefinition, WorkflowRunInput } from "./types.js";
import type { WorkflowStep } from "./dag-engine.js";

/** 편집과 같은 권한 게이트. liveSteps 는 현재 정의 steps, restoredSteps 는 마스킹을 푼 복원 steps. */
export type AuthorizeWorkflowDefinitionRestoreSteps = (
  liveSteps: unknown[],
  restoredSteps: unknown[],
) => void | Promise<void>;

/** [C1b] 복원이 쓴 개정 행의 요약 — 값은 없다. 라우트(C2)가 감사 로그와 무변경 판정에 쓴다. */
export type WorkflowDefinitionRevisionRestoreSummary = {
  id: string;
  number: number;
  /** 복원 근거 리비전 행 id(source=restore 행의 restored_from_revision_id). */
  restoredFromRevisionId: string;
  /** 복원 근거 리비전의 number. */
  restoredFromRevisionNumber: number;
  changedKeys: string[];
};

export type RestoreWorkflowDefinitionRevisionResult = {
  definition: WorkflowDefinition;
  /** 아무 것도 바뀌지 않은 복원이면 null — 행도 없다. */
  revision: WorkflowDefinitionRevisionRestoreSummary | null;
};

export type RestoreWorkflowDefinitionRevisionInput = {
  companyId: string;
  workflowDefinitionId: string;
  revisionId: string;
  /** [결정 6] 호출자가 복원 직전까지 봤던 최신 리비전 id. 지금 최고 number 와 다르면 409. */
  expectedLatestRevisionId: string;
  actor?: WorkflowDefinitionRevisionActor;
  /** 필수 권한 게이트(C2: QA 정책 변경은 board 전용). 던지면 복원은 아무것도 쓰지 않고 실패한다. */
  authorizeSteps: AuthorizeWorkflowDefinitionRestoreSteps;
};

/** 정의·리비전 어느 쪽이 없거나 다른 회사 것인지 알려주지 않는 하나의 404 문구. */
const RESTORE_TARGET_NOT_FOUND_MESSAGE = "workflow_definition_restore_target_not_found";

/** [S7-1 U1] 거부의 기계 판별 코드 — 문구가 시작하는 고정 이름과 항상 같다. UI 는 문구가
 *   아니라 이 코드로 거부 사유를 매핑한다(라우트의 404 는 코드가 없으므로 UI 가 상태만으로
 *   target_not_found 로 판단한다). */
const RESTORE_SOURCE_NOT_ALLOWED_CODE = "workflow_definition_restore_source_not_allowed";
const RESTORE_OUTDATED_VIEW_CODE = "workflow_definition_restore_outdated_view";
const RESTORE_MASKED_VALUE_MISSING_CODE = "workflow_definition_restore_masked_value_missing";
const RESTORE_ARCHIVED_STATUS_CODE = "workflow_definition_restore_archived_status";
const RESTORE_MISSING_REFERENCE_CODE = "workflow_definition_restore_missing_reference";

/** 스냅싯 키(설계 §4, snake_case)를 정의 패치 컬럼으로 옮긴다. 스냅싯 밖 컬럼은 패치에 없다. */
function buildRestorePatch(
  snapshot: WorkflowDefinitionSnapshot,
): Partial<Omit<WorkflowDefinition, "id" | "createdAt" | "updatedAt">> {
  return {
    name: snapshot.name as string,
    description: (snapshot.description ?? null) as string | null,
    status: snapshot.status as string | undefined,
    // null 이면 steps 분기 자체가 건너뛰어져 원본 steps 가 그대로 유지된다(fail-safe).
    steps: snapshot.steps_json as WorkflowStep[],
    schedule: (snapshot.schedule ?? null) as string | null,
    timezone: (snapshot.timezone ?? null) as string | null,
    deadlineTime: (snapshot.deadline_time ?? null) as string | null,
    timeoutMinutes: (snapshot.timeout_minutes ?? null) as number | null,
    maxDailyRuns: (snapshot.max_daily_runs ?? null) as number | null,
    maxConcurrentRuns: (snapshot.max_concurrent_runs ?? null) as number | null,
    triggerLabels: (snapshot.trigger_labels ?? []) as string[],
    labelIds: (snapshot.label_ids ?? []) as string[],
    projectId: (snapshot.project_id ?? null) as string | null,
    goalId: (snapshot.goal_id ?? null) as string | null,
    missionId: (snapshot.mission_id ?? null) as string | null,
    createParentIssuePolicy: (snapshot.create_parent_issue_policy ?? null) as string | null,
    executionMode: (snapshot.execution_mode ?? null) as string | null,
    dynamicPlanBootstrapOnly: (snapshot.dynamic_plan_bootstrap_only ?? false) as boolean,
    runInputs: (snapshot.run_inputs ?? []) as WorkflowRunInput[],
    source: (snapshot.source ?? null) as string | null,
    sourceKind: (snapshot.source_kind ?? null) as string | null,
    legacyMetadata: (snapshot.legacy_metadata ?? {}) as Record<string, unknown>,
  };
}

/** 스냅싯이 참조하는 project/goal/mission 이 이미 없는 필드 이름을 모은다(값은 다루지 않는다). */
async function collectMissingSnapshotReferences(
  tx: Db,
  snapshot: WorkflowDefinitionSnapshot,
): Promise<string[]> {
  const fields: string[] = [];
  if (typeof snapshot.project_id === "string" && snapshot.project_id) {
    const [row] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, snapshot.project_id))
      .limit(1);
    if (!row) fields.push("project_id");
  }
  if (typeof snapshot.goal_id === "string" && snapshot.goal_id) {
    const [row] = await tx
      .select({ id: goals.id })
      .from(goals)
      .where(eq(goals.id, snapshot.goal_id))
      .limit(1);
    if (!row) fields.push("goal_id");
  }
  if (typeof snapshot.mission_id === "string" && snapshot.mission_id) {
    const [row] = await tx
      .select({ id: missions.id })
      .from(missions)
      .where(eq(missions.id, snapshot.mission_id))
      .limit(1);
    if (!row) fields.push("mission_id");
  }
  return fields;
}

/**
 * [S7-1 stage C1] 리비전 하나를 현재 정의에 복원한다. 모든 읽기·검사·쓰기가 하나의 트랜잭션에서
 * 일어나고, 거부(409/404/422)는 아무것도 쓰지 않는다. 복원은 이미 시작된 run 에 영향을 주지
 * 않는다. 성공하면 갱신된 정의와 [C1b] 쓴 개정 행의 요약(id·number·복원 근거 리비전 id 와 그
 * number·변경 키)을 돌려준다; 아무 것도 바뀌지 않은 복원은 행을 남기지 않아 요약이 null 이다.
 */
export async function restoreWorkflowDefinitionRevision(
  db: Db,
  input: RestoreWorkflowDefinitionRevisionInput,
): Promise<RestoreWorkflowDefinitionRevisionResult> {
  return db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;

    // [결정 7] 정의 행을 먼저 잠근다 — 회사 스코프라 다른 회사 행은 잠기지도 않는다.
    const [beforeRow] = await tx
      .select()
      .from(workflowDefinitions)
      .where(
        and(
          eq(workflowDefinitions.id, input.workflowDefinitionId),
          eq(workflowDefinitions.companyId, input.companyId),
        ),
      )
      .for("no key update")
      .limit(1);
    if (!beforeRow) {
      throw new HttpError(404, RESTORE_TARGET_NOT_FOUND_MESSAGE, {
        code: RESTORE_TARGET_NOT_FOUND_MESSAGE,
      });
    }

    // [결정 3] paqo·quality 정의는 복원하지 않는다(불변 계약).
    if (!isWorkflowDefinitionRevisionRecordable(beforeRow.sourceKind)) {
      throw new HttpError(
        409,
        `workflow_definition_restore_source_not_allowed: ${beforeRow.sourceKind ?? "unknown"}`,
        { code: RESTORE_SOURCE_NOT_ALLOWED_CODE },
      );
    }

    // [결정 6] 호출자가 본 최신 리비전이 지금도 최고 number 인지 확인한다.
    const [latest] = await tx
      .select({ id: workflowDefinitionRevisions.id })
      .from(workflowDefinitionRevisions)
      .where(
        and(
          eq(workflowDefinitionRevisions.companyId, input.companyId),
          eq(workflowDefinitionRevisions.workflowDefinitionId, input.workflowDefinitionId),
        ),
      )
      .orderBy(desc(workflowDefinitionRevisions.number))
      .limit(1);
    if (!latest || latest.id !== input.expectedLatestRevisionId) {
      throw new HttpError(
        409,
        "workflow_definition_restore_outdated_view: the expected latest revision is not the current highest one",
        { code: RESTORE_OUTDATED_VIEW_CODE },
      );
    }

    // 대상 리비전 — 같은 회사·같은 정의 스코프로만 찾는다.
    const revision = await getWorkflowDefinitionRevision(tx, {
      companyId: input.companyId,
      workflowDefinitionId: input.workflowDefinitionId,
      revisionId: input.revisionId,
    });
    if (!revision) {
      throw new HttpError(404, RESTORE_TARGET_NOT_FOUND_MESSAGE, {
        code: RESTORE_TARGET_NOT_FOUND_MESSAGE,
      });
    }

    // [결정 5] 마스킹값은 live 값으로 병합한다; 대응이 없으면 필드만 이름지어 거절한다.
    const liveSnapshot = buildWorkflowDefinitionSnapshot(beforeRow);
    const merged = mergeMaskedWorkflowDefinitionSnapshot(revision.snapshot, liveSnapshot);
    if (!merged.ok) {
      throw new HttpError(422, "workflow_definition_restore_masked_value_missing", {
        code: RESTORE_MASKED_VALUE_MISSING_CODE,
        fields: merged.missingFields,
      });
    }
    const restoredSnapshot = merged.snapshot;

    // 보관은 보관 가드 전용이다: 활성 정의를 archived 상태로 복원하지 않는다.
    if (restoredSnapshot.status === "archived" && beforeRow.status !== "archived") {
      throw new HttpError(
        409,
        "workflow_definition_restore_archived_status: archiving a definition goes through the archive guard",
        { code: RESTORE_ARCHIVED_STATUS_CODE },
      );
    }

    // 스냅싯의 project/goal/mission 이 이미 없으면 FK 오류 대신 필드를 이름지어 422.
    const missingReferences = await collectMissingSnapshotReferences(tx, restoredSnapshot);
    if (missingReferences.length > 0) {
      throw new HttpError(422, "workflow_definition_restore_missing_reference", {
        code: RESTORE_MISSING_REFERENCE_CODE,
        fields: missingReferences,
      });
    }

    // 편집과 같은 권한 게이트 — 마스킹을 푼 복원 steps 를 넘긴다(C2: QA 정책 board-only 검사).
    await input.authorizeSteps(
      Array.isArray(beforeRow.stepsJson) ? beforeRow.stepsJson : [],
      Array.isArray(restoredSnapshot.steps_json) ? restoredSnapshot.steps_json : [],
    );

    // 일반 편집 경로와 같은 검증(quality 소유·DAG·도구 준비·하위 순환·실행 입력·스토어 단계 규칙)을
    // 통과시키고, internalRestore 로 리비전의 원본 steps 를 그대로 저장한다.
    const patch = buildRestorePatch(restoredSnapshot);
    const updated = await workflowService.updateDefinition(tx, input.workflowDefinitionId, patch, {
      actor: input.actor,
      internalRestore: {
        steps: patch.steps ?? [],
        restoredFromRevisionId: revision.id,
      },
    });
    if (!updated) {
      // 잠근 행이 같은 트랜잭션 안에서 사라질 수 없다 — 도달 불가능한 방어적 fail-closed.
      throw new HttpError(404, RESTORE_TARGET_NOT_FOUND_MESSAGE, {
        code: RESTORE_TARGET_NOT_FOUND_MESSAGE,
      });
    }

    // [C1b] 쓴 행을 복원 트랜잭션 안, 정의 행 잠금이 유지된 상태에서 다시 읽는다(커밋 뒤 재읽기
    // 금지 — 다른 기록자는 정의 행을 먼저 잠가야 하므로 잠금 안에서는 이 쓰기만 최고 행이다).
    // 쓰기 전에 읽은 latest 와 id 가 같으면 아무 것도 바뀌지 않았다(무변경은 행이 없다).
    const [newest] = await tx
      .select({
        id: workflowDefinitionRevisions.id,
        number: workflowDefinitionRevisions.number,
        restoredFromRevisionId: workflowDefinitionRevisions.restoredFromRevisionId,
        changedKeys: workflowDefinitionRevisions.changedKeys,
      })
      .from(workflowDefinitionRevisions)
      .where(
        and(
          eq(workflowDefinitionRevisions.companyId, input.companyId),
          eq(workflowDefinitionRevisions.workflowDefinitionId, input.workflowDefinitionId),
        ),
      )
      .orderBy(desc(workflowDefinitionRevisions.number))
      .limit(1);
    return {
      definition: updated,
      revision: newest && newest.id !== latest.id
        ? {
          id: newest.id,
          number: newest.number,
          restoredFromRevisionId: newest.restoredFromRevisionId ?? revision.id,
          restoredFromRevisionNumber: revision.number,
          changedKeys: newest.changedKeys ?? [],
        }
        : null,
    };
  });
}
