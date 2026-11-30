import type { Router } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { workflowTransitionEvents, type Db, type issues } from "@paperclipai/db";
import type {
  missionOwnerDecisionSubmitSchema,
  MissionOwnerDecisionSubmit,
} from "@paperclipai/shared/validators/workflow-agent-api";
import type { ownerSelfReplacementSchema, OwnerSelfReplacement } from "@paperclipai/shared/validators/workflow-replacement";
import type { ownerExecuteApiSchema, OwnerExecuteApi } from "@paperclipai/shared/validators/mission-owner-authority";
import type { validate } from "../middleware/validate.js";
import type { hermesOpsMutationGuard } from "../middleware/hermes-ops-mutation-guard.js";
import type { assertCompanyAccess, getActorInfo } from "./authz.js";
import type { logActivity } from "../services/activity-log.js";
import type { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import type { ownerSelfReplacement } from "../services/workflow/owner-self-replacement.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";
import type { ownerExecuteDecisionWindow } from "../services/missions/owner-execute-decision-window.js";
import { HttpError } from "../errors.js";

type OwnerRecoveryAgentRouteDependencies = {
  readonly db: Db;
  readonly hermesOpsMutationGuard: typeof hermesOpsMutationGuard;
  readonly validate: typeof validate;
  readonly routeParam: (value: string | string[] | undefined, name: string) => string;
  readonly loadIssue: (db: Db, issueId: string) => Promise<Pick<typeof issues.$inferSelect, "id" | "companyId" | "identifier">>;
  readonly assertCompanyAccess: typeof assertCompanyAccess;
  readonly getActorInfo: typeof getActorInfo;
  readonly missionOwnerDecisionSubmitSchema: typeof missionOwnerDecisionSubmitSchema;
  readonly submitMissionOwnerDecision: typeof submitMissionOwnerDecision;
  readonly logActivity: typeof logActivity;
  readonly ownerSelfReplacementSchema: typeof ownerSelfReplacementSchema;
  readonly ownerSelfReplacement: typeof ownerSelfReplacement;
  readonly ownerExecuteApiSchema: typeof ownerExecuteApiSchema;
  readonly ownerExecuteDecisionWindow: typeof ownerExecuteDecisionWindow;
};

export function registerOwnerRecoveryAgentRoutes(router: Router, deps: OwnerRecoveryAgentRouteDependencies) {
  const {
    db, hermesOpsMutationGuard, validate, routeParam, loadIssue, assertCompanyAccess, getActorInfo,
    missionOwnerDecisionSubmitSchema, submitMissionOwnerDecision, logActivity,
    ownerSelfReplacementSchema, ownerSelfReplacement, ownerExecuteApiSchema, ownerExecuteDecisionWindow,
  } = deps;

  // [P0-21] 읽기는 409 를 쓰지 않는다. 요청 레코드가 아예 없는 앵커에서 read 가 fail-closed 되면
  // 그 상황은 '현재 요청 없음'이므로 라우트의 기존 null 현재요청 shape(200)로 답한다. 앵커에
  // 요청 흔적이 있는 불일치는 문서화된 fail-closed(409) 그대로이고, 401/403 은 손대지 않는다.
  const noCurrentRequest = (anchorIssueId: string) => ({ lifetimeId: null, requestKey: null,
    anchorIssueId, scope: null, recoveryNeeded: false, closure: null, card: null, delivery: null, resubmit: null });
  const hasAnyOwnerHumanRequestRecord = async (companyId: string, issueId: string) => {
    const [row] = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.issueId, issueId),
        inArray(workflowTransitionEvents.eventType, ["owner_human_current_v1", "owner_human_lifetime_v1"]))).limit(1);
    return Boolean(row);
  };

  router.get("/issues/:id/owner-recovery/decision/current", async (req, res) => {
    const issue = await loadIssue(db, routeParam(req.params.id, "id"));
    assertCompanyAccess(req, issue.companyId);
    const current = await readOwnerHumanRequest({ db, issueId: issue.id,
      companyId: issue.companyId, actor: getActorInfo(req) })
      .catch(async (error: unknown) => {
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
        if (await hasAnyOwnerHumanRequestRecord(issue.companyId, issue.id)) throw error;
        return noCurrentRequest(issue.id);
      });
    res.json(current);
  });

  router.post("/issues/:id/owner-recovery/decision", hermesOpsMutationGuard("owner_recovery.decision.submit"), validate(missionOwnerDecisionSubmitSchema), async (req, res) => {
    const issue = await loadIssue(db, routeParam(req.params.id, "id"));
    assertCompanyAccess(req, issue.companyId);
    const actor = getActorInfo(req);
    const data: MissionOwnerDecisionSubmit = req.body;
    const recorded = await submitMissionOwnerDecision({ db, issueId: issue.id, actor, data });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.owner_recovery_decision_submitted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        decision: recorded.submission.decision,
        decisionEventId: recorded.eventId,
      },
    });
    res.status(201).json({ eventId: recorded.eventId, createdAt: recorded.createdAt, decision: recorded.submission.decision,
      ...(recorded.lifetimeId ? { lifetimeId: recorded.lifetimeId,
        humanRequest: recorded.humanRequest, operatorDecisionId: recorded.operatorDecisionId } : {}),
    });
  });

  // 오너 에이전트 자기 미션 실패 런의 교정 메타데이터 replacement — 승인과 신규 런 입장을
  // 한 트랜잭션으로 기록한다. 인가는 owner-recovery 결정 라우트와 동일 체인이다.
  router.post("/issues/:id/owner-recovery/replacement", hermesOpsMutationGuard("owner_recovery.replacement.self_approve"), validate(ownerSelfReplacementSchema), async (req, res) => {
    const issue = await loadIssue(db, routeParam(req.params.id, "id"));
    assertCompanyAccess(req, issue.companyId);
    const actor = getActorInfo(req);
    const data: OwnerSelfReplacement = req.body;
    const result = await ownerSelfReplacement(db, { issueId: issue.id, actor, request: data });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.owner_recovery_replacement_recorded",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        approvalId: result.approval.id,
        sourceRunId: data.sourceRunId,
        targetRunId: result.targetRunId,
        replay: result.replay,
      },
    });
    res.status(201).json({ approvalId: result.approval.id, status: result.approval.status,
      targetRunId: result.targetRunId, replay: result.replay });
  });

  // 오너 결정 API 창구로 mission_owner_execute 오퍼레이션을 제출한다. 오너액션 이슈 웨이크 런에는
  // 스텝이 없어 런 도구 계약(플러그인 도구 라우트)이 만들어지지 않으므로(2026-10-17 사고, 403),
  // 같은 owner-recovery 인가 체인의 API 창구가 기존 executeMissionOwnerAction 검증·펜스·원장을
  // 그대로 재사용해 실행한다. 응답은 실행 결과 투영이라 신규·replay 모두 200 이다.
  router.post("/issues/:id/owner-recovery/execute", hermesOpsMutationGuard("owner_recovery.execute.submit"), validate(ownerExecuteApiSchema), async (req, res) => {
    const issue = await loadIssue(db, routeParam(req.params.id, "id"));
    assertCompanyAccess(req, issue.companyId);
    const actor = getActorInfo(req);
    const data: OwnerExecuteApi = req.body;
    const submitted = await ownerExecuteDecisionWindow(db, { issueId: issue.id, actor, request: data });
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.owner_recovery_execute_submitted",
      entityType: "issue",
      entityId: issue.id,
      details: {
        identifier: issue.identifier,
        operation: submitted.result.operation,
        actionId: submitted.result.actionId,
        state: submitted.result.state,
        reasonCode: submitted.result.reasonCode,
      },
    });
    res.status(200).json(submitted.result);
  });
}
