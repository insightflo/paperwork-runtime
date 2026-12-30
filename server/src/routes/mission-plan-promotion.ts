// server/src/routes/mission-plan-promotion.ts
//
// [파일 목적] S7-2 Stage 1 승격 라우트 — POST /companies/:companyId/missions/:missionId/plan/
//   promote-workflow. 완료·PLAN-QA 검증·실행 완료 미션의 PAQO 그래프를 paused 초안 워크플로
//   정의로 승격하는 services/missions/mission-plan-promotion.ts 의 HTTP 표면이다.
// [권한] 의도적으로 board 전용으로 missions.ts:300-301 과 같은 조합(assertBoard →
//   assertCompanyWriteAccess, access 인자 선두)을 쓴다 — 자율 에이전트가 스스로 반복
//   워크플로를 승격하는 것을 차단한다. hermesOpsMutationGuard 는 board 전용 라우트에
//   적용 대상이 아니다(N/A).
// [본문 계약] 인라인 zod .strict() 스키마(name/description 선택). 빈/누락 본문은 {} 로
//   취급하고 알 수 없는 키는 400. Stage 1 서버 전용 계약이라 packages/shared 두지 않는다
//   (UI 소비자 없음 — Stage 2 에서 UI 연결 시 공유 검증기로 올린다).
// [감사] logActivity details 는 메타데이터만 담는다(missionId, source/promoted definition id,
//   stepCount, reused) — no-secret-format-in-logs 규칙 준수. 응답은 신규 201 / 재사용 200.

import { Router } from "express";
import { z } from "zod";
import { type Db } from "@paperwork/db";
import { accessService } from "../services/access.js";
import { logActivity } from "../services/activity-log.js";
import { promoteCompletedMissionPlanToWorkflow } from "../services/missions/mission-plan-promotion.js";
import { assertBoard, getActorInfo } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";
import { workflowDefinitionRevisionActor } from "./workflow-qa-config-auth.js";
import { serializeDefinition, workflowDomainCall } from "./workflow-definition-http.js";

const promoteWorkflowBodySchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).optional(),
  })
  .strict();

export function mountMissionPlanPromotion(router: Router, db: Db) {
  const access = accessService(db);
  router.post("/companies/:companyId/missions/:missionId/plan/promote-workflow", async (req, res) => {
    const { companyId, missionId } = req.params;
    // 빈/누락 본문은 {} 로 취급(middleware/validate 와 같은 400 계약, 인라인 검증).
    const parsed = promoteWorkflowBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Validation error", details: parsed.error.errors });
      return;
    }
    assertBoard(req);
    await assertCompanyWriteAccess(access, req, companyId);
    const result = await workflowDomainCall(() =>
      promoteCompletedMissionPlanToWorkflow(db, {
        companyId,
        missionId,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
        actor: workflowDefinitionRevisionActor(req),
      }),
    );
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      action: "mission.plan_promoted_workflow",
      entityType: "workflow_definition",
      entityId: result.workflow.id,
      details: {
        missionId,
        sourceWorkflowDefinitionId: result.sourceWorkflowDefinitionId,
        promotedWorkflowDefinitionId: result.workflow.id,
        stepCount: result.workflow.steps.length,
        reused: result.reused,
      },
    });
    res.status(result.reused ? 200 : 201).json({
      workflow: serializeDefinition(result.workflow),
      reused: result.reused,
      sourceWorkflowDefinitionId: result.sourceWorkflowDefinitionId,
      sourceWorkflowRunId: result.sourceWorkflowRunId,
    });
  });
}
