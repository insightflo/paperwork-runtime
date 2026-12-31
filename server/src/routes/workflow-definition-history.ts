// server/src/routes/workflow-definition-history.ts
//
// [파일 목적] 워크플로 정의 개정 이력·복원 라우트(S7-1 stage C2). routes/workflows.ts 안에
//   마운트된다(app.ts 순서는 그대로). 목록/상대는 GET /workflows/:workflowId 와 같은 접근 검사
//   (canAccessRecord — 미상·타 회사는 그 라우트의 기존 404 답변)를, 복원은 PATCH
//   /workflows/:workflowId 와 같은 접근 검사를 같은 순서로 쓴다.
// [계약] 복원 본문은 strict 스키마 { expectedLatestRevisionId: uuid } 하나만 받는다(누락·과잉은
//   400). 복원은 서비스(definition-revision-restore)를 workflowDomainCall 로 감싸 호출해 엔진의
//   평범한 오류가 편집과 같은 코드(불량 step graph 422, 불량 runInputs 선언 422, 실행 입력값
//   오류 400)로 번역되고 500 이 되지 않는다. 서비스의 HttpError 코드(404·409·422)는 그대로
//   흐른다 — 오래된 뷰 409 는 서비스 사전검사가 먼저라 QA 정책 403 보다 먼저 나올 수 있다.
//   QA 정책 board-only 검사는 authorizeSteps 콜백으로 주입된다(마스킹을 푼 복원 steps 를 본다).
//   복원도 편집·생성과 같은 비차단 config-hygiene advisory(requiredCompanySkills 미부착,
//   자격 스텝 없으면 db 미접촉, 조회 오류 시 fail-open)를 JSON 헤더에 남긴다.
//   목록은 최신(number)순 최대 100건(라우트 절단)의 요약 필드만 내보내고 스냅싯은 없다; 상세는
//   같은 필드에 저장된(마스킹된) 스냅싯을 더한다. 감사 로그는 복원이 행을 쓴 경우에만 한 건
//   (workflow.definition_restored) — 리비전 번호와 변경 키만 담고 값은 담지 않는다.
// [순환 방지] 이 파일은 routes/workflows.ts 를 import 하지 않는다(공유 표현은
//   workflow-definition-http.ts).

import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperwork/db";
import type { WorkflowDefinitionRevisionRow } from "../services/workflow/definition-revisions.js";
import { listWorkflowDefinitionRevisions, getWorkflowDefinitionRevision } from "../services/workflow/definition-revisions.js";
import { restoreWorkflowDefinitionRevision } from "../services/workflow/definition-revision-restore.js";
import { workflowService } from "../services/workflow/engine.js";
import {
  findWorkflowDefinitionStepWarningsWithNodeFallback,
  summarizeDefinitionStepWarningsWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8c.js";
import { lintWorkflowDefinitionSelectors } from "../services/workflow/workflow-definition-selector-lint.js";
import { logActivity } from "../services/activity-log.js";
import { accessService } from "../services/access.js";
import { validate } from "../middleware/validate.js";
import { notFound } from "../errors.js";
import { getActorInfo } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";
import {
  assertWorkflowQaConfigWrite,
  workflowDefinitionRevisionActor,
} from "./workflow-qa-config-auth.js";
import {
  canAccessRecord,
  collectWorkflowAuthoringWarningsWithSkills,
  emitConfigHygieneWarnings,
  logDefinitionStepWarnings,
  serializeDefinition,
  workflowDomainCall,
} from "./workflow-definition-http.js";

/** 목록 상한(계획 C2 1항): 라우트에서 자른다 — 서비스 list 는 제한이 없다. */
const REVISIONS_LIST_LIMIT = 100;

/** [계획 C2 2항] 복원 본문 계약 — 정확히 이 필드 하나만. */
const restoreWorkflowDefinitionRevisionBodySchema = z.object({
  expectedLatestRevisionId: z.string().uuid(),
}).strict();

/** 목록·상세 공통 요약 필드. 스냅싯은 목록에 없고 상세에만 붙는다. */
function serializeRevisionSummary(row: WorkflowDefinitionRevisionRow): Record<string, unknown> {
  return {
    id: row.id,
    number: row.number,
    source: row.source,
    restoredFromRevisionId: row.restoredFromRevisionId,
    changedKeys: row.changedKeys,
    actorAgentId: row.actorAgentId,
    actorUserId: row.actorUserId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function workflowDefinitionHistoryRoutes(db: Db): Router {
  const router = Router();
  const access = accessService(db);
  const actorForActivity = getActorInfo;

  router.get("/workflows/:workflowId/revisions", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    const rows = await listWorkflowDefinitionRevisions(db, {
      companyId: definition.companyId,
      workflowDefinitionId: workflowId,
    });
    res.json(rows.slice(0, REVISIONS_LIST_LIMIT).map(serializeRevisionSummary));
  });

  router.get("/workflows/:workflowId/revisions/:revisionId", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    const revision = await getWorkflowDefinitionRevision(db, {
      companyId: definition.companyId,
      workflowDefinitionId: workflowId,
      revisionId: req.params.revisionId as string,
    });
    if (!revision) {
      throw notFound("Workflow definition revision not found");
    }
    res.json({ ...serializeRevisionSummary(revision), snapshot: revision.snapshot });
  });

  router.post(
    "/workflows/:workflowId/revisions/:revisionId/restore",
    validate(restoreWorkflowDefinitionRevisionBodySchema),
    async (req, res) => {
      const workflowId = req.params.workflowId as string;
      const revisionId = req.params.revisionId as string;
      // [계획 C2 2항] PATCH /workflows/:workflowId 와 같은 검사를 같은 순서로.
      const definition = await workflowService.getDefinition(db, workflowId);
      if (!definition || !canAccessRecord(req, definition.companyId)) {
        throw notFound("Workflow definition not found");
      }
      await assertCompanyWriteAccess(access, req, definition.companyId);

      const result = await workflowDomainCall(() =>
        restoreWorkflowDefinitionRevision(db, {
          companyId: definition.companyId,
          workflowDefinitionId: workflowId,
          revisionId,
          expectedLatestRevisionId: req.body.expectedLatestRevisionId,
          actor: workflowDefinitionRevisionActor(req),
          // QA 정책 검사: 편집과 같은 board-only 게이트를 복원 steps 에 적용한다(양방향).
          authorizeSteps: (liveSteps, restoredSteps) =>
            assertWorkflowQaConfigWrite(req, restoredSteps, liveSteps),
        }));

      // 복원은 항상 steps 를 쓴다 — 편집 라우트(steps 쓰기)와 같은 경고·응답 모양.
      const warnings = await findWorkflowDefinitionStepWarningsWithNodeFallback(result.definition.steps);
      logDefinitionStepWarnings({ workflowId, companyId: definition.companyId }, warnings);
      // [S6-2b] 편집·생성과 같은 비차단 advisory 로더: 자격 스텝 없으면 db 미접촉, 조회 오류 시
      //   fail-open(기본 경고만) — 복원 자체는 절대 거부되지 않는다.
      emitConfigHygieneWarnings(
        res,
        { workflowId, companyId: definition.companyId },
        await collectWorkflowAuthoringWarningsWithSkills(db, definition.companyId, result.definition.steps),
      );

      // [계획 C2 4항] 행을 쓴 복원만 감사 로그 한 건: 리비전 번호와 변경 키, 값은 없다.
      const actor = actorForActivity(req);
      if (result.revision) {
        await logActivity(db, {
          companyId: definition.companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          action: "workflow.definition_restored",
          entityType: "workflow",
          entityId: workflowId,
          details: {
            revisionNumber: result.revision.number,
            restoredFromRevisionNumber: result.revision.restoredFromRevisionNumber,
            changedKeys: result.revision.changedKeys,
            ...(warnings.length
              ? { definitionWarnings: await summarizeDefinitionStepWarningsWithNodeFallback(warnings) }
              : {}),
          },
        });
      }

      const selectorLintWarnings = lintWorkflowDefinitionSelectors(result.definition.steps);
      res.json({
        ...serializeDefinition(result.definition),
        warnings,
        ...(selectorLintWarnings.length > 0 ? { selectorLintWarnings } : {}),
      });
    },
  );

  return router;
}
