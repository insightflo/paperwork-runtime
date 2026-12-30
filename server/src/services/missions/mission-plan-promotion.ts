// server/src/services/missions/mission-plan-promotion.ts
//
// [파일 목적] S7-2 Stage 1 — 완료된 즉시 계획(ad-hoc) 미션의 PAQO 실행 그래프를 반복 가능한
//   paused 초안 workflow_definitions 행으로 승격한다. 5개 fail-closed 구조 게이트(미션 완료 →
//   최신 계획 + PAQO/PLAN-QA 참조 → 완료 후 구조화 PLAN-QA PASS → PAQO 실행 완료 → QA 스텝
//   포함 검증)를 통과한 뒤에만 생성하며, 기존 정의·스케줄러·활성 워크플로에는 부작용이 없다.
// [완료 후 PLAN-QA 판정] terminal cleanup 이 계획을 'completed' 로 플립하므로 status='active'
//   를 요구하는 기존 reader(readPlanQaVerdict 등)는 못 쓴다. 대신 최신 아티팩트(상태 무관)의
//   refs 를 readPlanQaRef 로 읽고, issues.qualityPlanQaBinding 표식(정규 marker 스키마로
//   파싱 — supersede·비파싱 모두 409)과 mission_plan_qa_verdicts 구조화 행(sourceCommentId
//   IS NULL, decisionHash 일치, verdict='pass')만을 권위로 삼는다(규칙 9: refs 는 권위 아님).
// [기록된 설계 결정] (1) 표식이 null 인 구형(pre-T7) 검토는 구조화 pass 행이 존재하면
//   승인한다(readPlanQaVerdict 구형 분기와 동일 기준, 전용 테스트로 고정). (2) 완료 후 reader
//   는 manifest 가독성·blockedPlanQaTemplates 을 재검사하지 않는다 — 판정은 완료 시점에
//   유효했고 시도가 끝났기 때문(policy-base drift 는 활성 미션 경로의 문제다).
//   (3) 멱등 조회는 앱 수준 최선형이다((companyId, sourceKind, definitionHash, status!='archived')
//   — missionId IS NULL 초안에 DB 유니크 제약이 없어 동시 POST 두 건이 두 행을 만들 수
//   있다. 테스트는 순차 멱등만 검증한다.
// [외부 연결] routes/mission-plan-promotion.ts 가 actor 를 전달해 호출한다. 최초 개정(number=1,
//   source='create')은 createWorkflowDefinitionWithNormalization 내부 트랜잭션에 기록되고
//   ('mission_plan_promote' 는 NON_RECORDED_SOURCE_KINDS 가 아님), 승격 행은
//   scheduler-candidates(status='active' AND schedule IS NOT NULL)가 절대 집지 않으므로
//   운영자가 PATCH /workflows/:workflowId 로 활성화하기 전까지 자동 실행되지 않는다.
// [수정시 주의] 이 파일은 절대 기존 workflow_definitions 행을 갱신·삭제하지 않는다. 복사된
//   최종 QA 스텝 description 은 원 미션의 successCriteria 문구를 그대로 유지한다(Stage 1
//   문서화된 동작 — 운영자가 paused 초안을 검토·수정한 뒤 활성화).

import { and, asc, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import {
  issues,
  missionPlanArtifacts,
  missionPlanQaVerdicts,
  missions,
  workflowDefinitions,
  workflowRuns,
  type Db,
} from "@paperwork/db";
import { conflict, notFound, unprocessable } from "../../errors.js";
import type { WorkflowDefinitionRevisionActor } from "../workflow/definition-revisions.js";
import { computePaqoDefinitionHash } from "../workflow/paqo-definition-identity.js";
import { createWorkflowDefinitionWithNormalization } from "../workflow/create-definition.js";
import { getWorkflowDefinitionById } from "../workflow/workflow-store.js";
import type { WorkflowStep } from "../workflow/dag-engine.js";
import type { WorkflowDefinition } from "../workflow/types.js";
import { readPlanQaRef } from "./owner-plan-qa-consumers.js";
import { planQaReviewBindingMarkerSchema } from "./plan-qa-review-binding.js";

export interface PromoteMissionPlanInput {
  companyId: string;
  missionId: string;
  /** 승격 정의 이름 오버라이드. 없으면 `${mission.title} (Workflow)`. */
  name?: string;
  /** 승격 정의 설명 오버라이드. 없으면 원본 PAQO 설명 → 미션 설명 순으로 폴백. */
  description?: string;
  /** 최초 개정(number=1, source='create')에 기록할 행위자. */
  actor?: WorkflowDefinitionRevisionActor;
}

export interface PromoteMissionPlanResult {
  workflow: WorkflowDefinition;
  /** true 면 기존 (companyId, sourceKind, definitionHash) 초안을 재사용했다(HTTP 200). */
  reused: boolean;
  /** 원본 PAQO 정의/실행 id — 재사용 시 저장된 lineage(legacyMetadata.promotedFrom) 우선. */
  sourceWorkflowDefinitionId: string;
  sourceWorkflowRunId: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** refs.paqoWorkflow 표시 전용 참조에서 실행에 필요한 두 id 만 꺼낸다(빠짐/nullable → fail-closed). */
function readPaqoWorkflowRef(refs: unknown): { workflowDefinitionId: string; workflowRunId: string } | null {
  if (!record(refs) || !record(refs.paqoWorkflow)) return null;
  const paqo = refs.paqoWorkflow;
  const workflowDefinitionId = typeof paqo.workflowDefinitionId === "string" ? paqo.workflowDefinitionId : null;
  const workflowRunId = typeof paqo.workflowRunId === "string" ? paqo.workflowRunId : null;
  if (!workflowDefinitionId || !workflowRunId) return null;
  return { workflowDefinitionId, workflowRunId };
}

/** 재사용 응답의 lineage 는 저장된 promotedFrom 이 원본이다(요청 시점의 참조와 다를 수 있다). */
function readStoredLineage(metadata: unknown): { workflowDefinitionId?: string; workflowRunId?: string } {
  if (!record(metadata) || !record(metadata.promotedFrom)) return {};
  const promotedFrom = metadata.promotedFrom;
  return {
    ...(typeof promotedFrom.workflowDefinitionId === "string" ? { workflowDefinitionId: promotedFrom.workflowDefinitionId } : {}),
    ...(typeof promotedFrom.workflowRunId === "string" ? { workflowRunId: promotedFrom.workflowRunId } : {}),
  };
}

function hasQaStep(steps: unknown[]): boolean {
  return steps.some((step) => record(step) && step.type === "qa");
}

/** [S7-2 Stage 1] 완료·PLAN-QA 검증·실행 완료 미션의 PAQO 그래프를 paused 초안 정의로 승격.
 * 모든 게이트는 구조화된 테이블 행만 읽고, 실패는 404/409/422 로 fail-closed 한다. */
export async function promoteCompletedMissionPlanToWorkflow(
  db: Db,
  input: PromoteMissionPlanInput,
): Promise<PromoteMissionPlanResult> {
  // Gate 1 — 미션은 해당 회사 스코프에 존재하고 completed 상태여야 한다.
  const [mission] = await db
    .select()
    .from(missions)
    .where(and(eq(missions.companyId, input.companyId), eq(missions.id, input.missionId)))
    .limit(1);
  if (!mission) throw notFound("Mission not found");
  if (mission.status !== "completed") throw conflict("mission_not_completed");

  // Gate 2 — 최신 계획 아티팩트(상태 무관: terminal cleanup 이 'completed' 로 플립). UNIQUE(missionId, revision).
  const [planRow] = await db
    .select()
    .from(missionPlanArtifacts)
    .where(and(eq(missionPlanArtifacts.companyId, input.companyId), eq(missionPlanArtifacts.missionId, input.missionId)))
    .orderBy(desc(missionPlanArtifacts.revision))
    .limit(1);
  if (!planRow) throw conflict("mission_plan_promote_plan_missing");
  const paqoRef = readPaqoWorkflowRef(planRow.refs);
  // workflowRunId 가 null 인 awaitingBoardStart 참조도 여기서 fail-closed 된다.
  if (!paqoRef) throw conflict("mission_plan_promote_paqo_ref_missing");
  const planQaRef = readPlanQaRef(planRow.refs);
  if (!planQaRef) throw conflict("mission_plan_promote_plan_qa_ref_missing");

  // Gate 3 — 완료 후 구조화 PLAN-QA PASS. 표식은 정규 marker 스키마로 파싱한다
  //   (loadPlanQaMarker 와 동일 계약). 원시 값이 있는데 파싱이 실패하면 구형 해석 금지(409).
  const [qaIssue] = await db
    .select({ binding: issues.qualityPlanQaBinding })
    .from(issues)
    .where(and(eq(issues.companyId, input.companyId), eq(issues.id, planQaRef.issueId)))
    .limit(1);
  if (!qaIssue) throw conflict("mission_plan_promote_plan_qa_issue_missing");
  if (qaIssue.binding !== null) {
    const marker = planQaReviewBindingMarkerSchema.safeParse(qaIssue.binding);
    if (!marker.success) throw conflict("quality_plan_qa_binding_invalid");
    if (marker.data.supersededAt !== null) throw conflict("quality_plan_qa_binding_superseded");
  }
  // 표식이 null(구형 검토)이어도 이 판정 행이 유일한 권위다: prose 유래(sourceCommentId != null)
  // 행은 표시/감사용이므로 제외하고, decisionHash·미션 스코프가 정확히 일치하는 구조화 PASS 요구.
  const [verdictRow] = await db
    .select({ verdict: missionPlanQaVerdicts.verdict })
    .from(missionPlanQaVerdicts)
    .where(
      and(
        eq(missionPlanQaVerdicts.companyId, input.companyId),
        eq(missionPlanQaVerdicts.missionId, input.missionId),
        eq(missionPlanQaVerdicts.planQaIssueId, planQaRef.issueId),
        eq(missionPlanQaVerdicts.decisionHash, planQaRef.decisionHash),
        isNull(missionPlanQaVerdicts.sourceCommentId),
        inArray(missionPlanQaVerdicts.verdict, ["pass", "request_changes"]),
      ),
    )
    .orderBy(desc(missionPlanQaVerdicts.createdAt), desc(missionPlanQaVerdicts.id))
    .limit(1);
  if (!verdictRow || verdictRow.verdict !== "pass") throw conflict("quality_plan_qa_verdict_missing");

  // Gate 4 — 참조된 PAQO 실행이 이 미션 스코프에서 완료 상태여야 한다(workflowId 도 참조와
  //   정확히 일치해야 한다 — 참조/실행 불일치를 조용히 통과시키지 않는다).
  const [runRow] = await db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.companyId, input.companyId),
        eq(workflowRuns.missionId, input.missionId),
        eq(workflowRuns.id, paqoRef.workflowRunId),
        eq(workflowRuns.workflowId, paqoRef.workflowDefinitionId),
      ),
    )
    .limit(1);
  if (!runRow) throw conflict("mission_plan_promote_paqo_run_missing");
  if (runRow.status !== "completed") throw conflict("mission_plan_promote_paqo_run_not_completed");

  // Gate 5 — 불변 PAQO 정의가 회사 스코프에 존재하고, 비어있지 않은 QA 스텝 포함 그래프여야 한다.
  //   정의 행 누락·sourceKind 불일치는 참조 불일치(409); 빈 steps/누락 QA 스텝만 422다.
  const [sourceRow] = await db
    .select()
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.companyId, input.companyId),
        eq(workflowDefinitions.id, paqoRef.workflowDefinitionId),
        eq(workflowDefinitions.sourceKind, "paqo"),
      ),
    )
    .limit(1);
  if (!sourceRow) throw conflict("mission_plan_promote_paqo_definition_missing");
  const sourceSteps = Array.isArray(sourceRow.stepsJson) ? sourceRow.stepsJson : [];
  if (sourceSteps.length === 0 || !hasQaStep(sourceSteps)) {
    throw unprocessable("mission_plan_promote_steps_missing_qa");
  }

  // 정준 해시는 이미 정규화된 PAQO steps 에 고정한다(재정규화는 고정점). 멱등 조회는 앱 수준
  //   최선형 — 같은 해시의 미보관 승격 초안이 있으면 재사용(HTTP 200)한다.
  const definitionHash = computePaqoDefinitionHash(sourceSteps as WorkflowStep[]);
  const [existing] = await db
    .select()
    .from(workflowDefinitions)
    .where(
      and(
        eq(workflowDefinitions.companyId, input.companyId),
        eq(workflowDefinitions.sourceKind, "mission_plan_promote"),
        eq(workflowDefinitions.definitionHash, definitionHash),
        ne(workflowDefinitions.status, "archived"),
      ),
    )
    .orderBy(asc(workflowDefinitions.createdAt), asc(workflowDefinitions.id))
    .limit(1);
  if (existing) {
    const workflow = await getWorkflowDefinitionById(db, existing.id);
    if (workflow) {
      const lineage = readStoredLineage(existing.legacyMetadata);
      return {
        workflow,
        reused: true,
        sourceWorkflowDefinitionId: lineage.workflowDefinitionId ?? sourceRow.id,
        sourceWorkflowRunId: lineage.workflowRunId ?? runRow.id,
      };
    }
    // 조회와 재판독 사이에 행이 사라진 극단적 경쟁: 기존 행을 만지지 않고 생성 경로로 회복.
  }

  const workflow = await createWorkflowDefinitionWithNormalization(
    db,
    {
      companyId: input.companyId,
      name: input.name?.trim() || `${mission.title} (Workflow)`,
      description: input.description ?? sourceRow.description ?? mission.description ?? null,
      steps: sourceSteps as WorkflowStep[],
      // 승격 초안은 절대 자동 실행되지 않는다: scheduler-candidates 는 status='active' AND
      // schedule IS NOT NULL 만 집는다. 활성화는 기존 PATCH /workflows/:workflowId 가 담당.
      status: "paused",
      schedule: null,
      missionId: null,
      definitionHash,
      executionMode: "static_dag",
      sourceKind: "mission_plan_promote",
      legacyMetadata: {
        promotedFrom: {
          missionId: mission.id,
          workflowDefinitionId: sourceRow.id,
          workflowRunId: runRow.id,
        },
      },
    },
    { actor: input.actor },
  );
  return { workflow, reused: false, sourceWorkflowDefinitionId: sourceRow.id, sourceWorkflowRunId: runRow.id };
}
