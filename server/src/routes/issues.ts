import { Router, type Request, type Response } from "express";
import { desc, eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { workflowStepRuns, heartbeatRuns } from "@paperwork/db";
import {
  addIssueCommentSchema,
  createIssueLabelSchema,
  createWorkItemSchema,
  checkoutIssueSchema,
  createIssueSchema,
  linkIssueApprovalSchema,
  updateIssueSchema, isUuidLike,
} from "@paperwork/shared";
import type { StorageService } from "../storage/types.js";
import { validate } from "../middleware/validate.js";
import { hermesOpsMutationGuard } from "../middleware/hermes-ops-mutation-guard.js";
import {
  accessService,
  agentService,
  executionWorkspaceService,
  goalService,
  heartbeatService,
  issueApprovalService,
  issueService,
  documentService,
  logActivity,
  projectService,
  workflowService,
  workProductService,
} from "../services/index.js";
import { logger } from "../middleware/logger.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";
import { assertCanAssignTaskInScope, type TaskAssignScopeTarget } from "./access-scope-route-helpers.js";
import { shouldWakeAssigneeOnCheckout } from "./issues-checkout-wakeup.js";
import { registerIssueAttachmentRoutes } from "./issues-attachments.js";
import { registerIssueDocumentRoutes } from "./issues-documents.js";
import {
  registerIssueWorkProductListRoute,
  registerIssueWorkProductMutationRoutes,
} from "./issues-work-products.js";
import { queueIssueAssignmentWakeup } from "../services/issue-assignment-wakeup.js";
import { autoResealStaleProducerWorkProductsOnDone } from "../services/work-products/auto-reseal-on-done.js";
import { applyIssueCreatedSideEffects } from "../services/issue-create-side-effects.js";
import { buildContextSafeFileViews } from "../services/context-safe-file-views.js";
import { buildMaintenanceDecisionContext } from "../services/maintenance/decision-context.js";
import { logMaintenanceDecisionActionMismatch } from "../services/maintenance/decision-audit.js";
import { syncSrbSourceIssueStatus } from "../services/srb/source-status-sync.js";
import { deliverOperatorInterruptForIssueComment } from "../services/operator-interrupt.js";
import { safeMarkerForIssue } from "../services/operator-approval-wait.js";
import { createPlanQaWakeupHandler } from "../services/missions/plan-qa-wakeup.js";
import { completeUnblockActionWithSourceHandback } from "../services/missions/owner-action-completion.js";
import { standaloneIssueExecutionContractService } from "../services/standalone-issue-execution-contract.js";
import { activityService } from "../services/activity.js";

const MAX_ISSUE_COMMENT_LIMIT = 500;
// [목적] 목록 페이지 윈도우 상한. 기본 limit은 두지 않고(전체 보드 절단 방지) 호출자가 넘길 때만 적용한다.
const MAX_ISSUE_LIST_LIMIT = 200;
const MAX_ISSUE_RUN_LIST_LIMIT = 100;

/** [목적] 양의 정수 쿼리만 통과시키고 그 외(빈 값·NaN·0·음수·소수)는 무시한다. */
function parsePositiveIntQuery(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/** [목적] limit 쿼리를 해석해 상한을 적용한다. 값이 없거나 잘못되면 limit을 적용하지 않는다. */
function parseIssueListLimit(value: unknown): number | undefined {
  const parsed = parsePositiveIntQuery(value);
  return parsed === undefined ? undefined : Math.min(parsed, MAX_ISSUE_LIST_LIMIT);
}

/** [목적] run 목록 limit 쿼리를 해석해 상한을 적용한다. */
function parseIssueRunListLimit(value: unknown): number | undefined {
  const parsed = parsePositiveIntQuery(value);
  return parsed === undefined ? undefined : Math.min(parsed, MAX_ISSUE_RUN_LIST_LIMIT);
}

/** [목적] offset 쿼리를 0 이상 정수로 해석한다. 값이 없거나 잘못되면 기본값 0이다. */
function parseNonNegativeIntQuery(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") return 0;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

export function issueRoutes(db: Db, storage: StorageService) {
  const router = Router();
  const svc = issueService(db);
  const activitySvc = activityService(db);
  const executionContractSvc = standaloneIssueExecutionContractService(db);
  const access = accessService(db);
  const heartbeat = heartbeatService(db);
  const enqueuePlanQaWakeup = createPlanQaWakeupHandler(
    heartbeat,
    { requestedByActorId: "issues-route-plan-qa", contextSource: "issues_route_plan_qa" },
  );
  const agentsSvc = agentService(db);
  const projectsSvc = projectService(db);
  const goalsSvc = goalService(db);
  const issueApprovalsSvc = issueApprovalService(db);
  const executionWorkspacesSvc = executionWorkspaceService(db);
  const workProductsSvc = workProductService(db);
  const documentsSvc = documentService(db);
  const workflowsSvc = workflowService;
  async function getIssueWorkflowWakeContext(issueId: string) {
    if (typeof db.select !== "function") return {};
    try {
      const stepRun = await db
        .select({
          workflowRunId: workflowStepRuns.workflowRunId,
          stepId: workflowStepRuns.stepId,
        })
        .from(workflowStepRuns)
        .where(eq(workflowStepRuns.issueId, issueId))
        .orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt))
        .limit(1)
        .then((rows) => rows[0] ?? null);
      if (!stepRun) return {};
      return {
        workflowRunId: stepRun.workflowRunId,
        workflowStepId: stepRun.stepId,
        stepId: stepRun.stepId,
      };
    } catch (err) {
      logger.warn({ err, issueId }, "failed to resolve workflow wake context for issue");
      return {};
    }
  }

  async function buildIssueWakeContext(issue: { id: string; missionId?: string | null }, source: string) {
    const workflowContext = await getIssueWorkflowWakeContext(issue.id);
    return {
      issueId: issue.id,
      taskId: issue.id,
      source,
      ...(issue.missionId ? { missionId: issue.missionId } : {}),
      ...workflowContext,
    };
  }

  async function assertCanManageIssueApprovalLinks(req: Request, res: Response, companyId: string) {
    await assertCompanyWriteAccess(access, req, companyId);
    if (req.actor.type === "board") return true;
    if (!req.actor.agentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    const actorAgent = await agentsSvc.getById(req.actor.agentId);
    if (!actorAgent || actorAgent.companyId !== companyId) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    if (actorAgent.role === "ceo" || Boolean(actorAgent.permissions?.canCreateAgents)) return true;
    res.status(403).json({ error: "Missing permission to link approvals" });
    return false;
  }

  function canCreateAgentsLegacy(agent: { permissions: Record<string, unknown> | null | undefined; role: string }) {
    if (agent.role === "ceo") return true;
    if (!agent.permissions || typeof agent.permissions !== "object") return false;
    return Boolean((agent.permissions as Record<string, unknown>).canCreateAgents);
  }

  async function assertCanAssignTasks(req: Request, companyId: string, scopeTarget?: TaskAssignScopeTarget) {
    return assertCanAssignTaskInScope(req, companyId, { access, agentsSvc, canCreateAgentsLegacy }, scopeTarget);
  }

  function requireAgentRunId(req: Request, res: Response) {
    if (req.actor.type !== "agent") return null;
    const runId = req.actor.runId?.trim();
    if (runId) return runId;
    res.status(401).json({ error: "Agent run id required" });
    return null;
  }

  async function assertAgentRunCheckoutOwnership(
    req: Request,
    res: Response,
    issue: { id: string; companyId: string; status: string; assigneeAgentId: string | null },
  ) {
    if (req.actor.type !== "agent") return true;
    const actorAgentId = req.actor.agentId;
    if (!actorAgentId) {
      res.status(403).json({ error: "Agent authentication required" });
      return false;
    }
    if (issue.status !== "in_progress" || issue.assigneeAgentId !== actorAgentId) {
      return true;
    }
    const runId = requireAgentRunId(req, res);
    if (!runId) return false;
    const ownership = await svc.assertCheckoutOwner(issue.id, actorAgentId, runId);
    if (ownership.adoptedFromRunId || ownership.repairedMalformedExecutionLock) {
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.checkout_lock_adopted",
        entityType: "issue",
        entityId: issue.id,
        details: {
          previousCheckoutRunId: ownership.adoptedFromRunId,
          checkoutRunId: runId,
          reason: ownership.repairedMalformedExecutionLock ? "malformed_same_run_execution_lock" : "stale_checkout_run",
        },
      });
    }
    return true;
  }

  async function auditMaintenanceActionMismatch(input: {
    actor: ReturnType<typeof getActorInfo>;
    issue: {
      id: string;
      companyId: string;
      identifier?: string | null;
      title?: string | null;
      description?: string | null;
      status?: string | null;
      priority?: string | null;
      metadata?: Record<string, unknown> | null;
      projectId?: string | null;
    };
    attemptedAction: string;
    attemptedStatus?: string | null;
    attemptedComment?: string | null;
  }) {
    const decision = buildMaintenanceDecisionContext({
      issue: {
        id: input.issue.id,
        identifier: input.issue.identifier,
        title: input.issue.title,
        description: input.issue.description,
        status: input.issue.status,
        priority: input.issue.priority,
        metadata: input.issue.metadata,
      },
      requestedStatus: input.attemptedStatus,
      guidance: null,
    });
    if (!decision) return;
    await logMaintenanceDecisionActionMismatch({
      db,
      companyId: input.issue.companyId,
      actor: input.actor,
      issue: {
        id: input.issue.id,
        identifier: input.issue.identifier,
        projectId: input.issue.projectId,
      },
      decision,
      attemptedAction: input.attemptedAction,
      attemptedStatus: input.attemptedStatus,
      attemptedComment: input.attemptedComment,
    }).catch((err) => {
      logger.warn({ err, issueId: input.issue.id }, "failed to write maintenance decision action mismatch audit");
    });
  }

  async function normalizeIssueIdentifier(rawId: string): Promise<string> {
    if (/^[A-Z]+-\d+$/i.test(rawId)) {
      const issue = await svc.getByIdentifier(rawId);
      if (issue) return issue.id;
      throw notFound("Issue not found");
    }
    if (!isUuidLike(rawId)) throw badRequest("Invalid issue id");
    return rawId.trim();
  }

  async function resolveIssueProjectAndGoal(issue: {
    companyId: string;
    projectId: string | null;
    goalId: string | null;
  }) {
    const projectPromise = issue.projectId ? projectsSvc.getById(issue.projectId) : Promise.resolve(null);
    const directGoalPromise = issue.goalId ? goalsSvc.getById(issue.goalId) : Promise.resolve(null);
    const [project, directGoal] = await Promise.all([projectPromise, directGoalPromise]);

    if (directGoal) {
      return { project, goal: directGoal };
    }

    const projectGoalId = project?.goalId ?? project?.goalIds[0] ?? null;
    if (projectGoalId) {
      const projectGoal = await goalsSvc.getById(projectGoalId);
      return { project, goal: projectGoal };
    }

    if (!issue.projectId) {
      const defaultGoal = await goalsSvc.getDefaultCompanyGoal(issue.companyId);
      return { project, goal: defaultGoal };
    }

    return { project, goal: null };
  }

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for all /issues/:id routes
  router.param("id", async (req, res, next, rawId) => {
    try {
      req.params.id = await normalizeIssueIdentifier(rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Resolve issue identifiers (e.g. "PAP-39") to UUIDs for company-scoped attachment routes.
  router.param("issueId", async (req, res, next, rawId) => {
    try {
      req.params.issueId = await normalizeIssueIdentifier(rawId);
      next();
    } catch (err) {
      next(err);
    }
  });

  // Common malformed path when companyId is empty in "/api/companies/{companyId}/issues".
  router.get("/issues", (_req, res) => {
    res.status(400).json({
      error: "Missing companyId in path. Use /api/companies/{companyId}/issues.",
    });
  });

  router.get("/work-items", (_req, res) => {
    res.status(400).json({
      error: "Missing companyId in path. Use /api/companies/{companyId}/work-items.",
    });
  });

  router.get("/companies/:companyId/issues", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const assigneeUserFilterRaw = req.query.assigneeUserId as string | undefined;
    const touchedByUserFilterRaw = req.query.touchedByUserId as string | undefined;
    const inboxArchivedByUserFilterRaw = req.query.inboxArchivedByUserId as string | undefined;
    const unreadForUserFilterRaw = req.query.unreadForUserId as string | undefined;
    const assigneeUserId =
      assigneeUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : assigneeUserFilterRaw;
    const touchedByUserId =
      touchedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : touchedByUserFilterRaw;
    const inboxArchivedByUserId =
      inboxArchivedByUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : inboxArchivedByUserFilterRaw;
    const unreadForUserId =
      unreadForUserFilterRaw === "me" && req.actor.type === "board"
        ? req.actor.userId
        : unreadForUserFilterRaw;

    if (assigneeUserFilterRaw === "me" && (!assigneeUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "assigneeUserId=me requires board authentication" });
      return;
    }
    if (touchedByUserFilterRaw === "me" && (!touchedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "touchedByUserId=me requires board authentication" });
      return;
    }
    if (inboxArchivedByUserFilterRaw === "me" && (!inboxArchivedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "inboxArchivedByUserId=me requires board authentication" });
      return;
    }
    if (unreadForUserFilterRaw === "me" && (!unreadForUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "unreadForUserId=me requires board authentication" });
      return;
    }

    const result = await svc.list(companyId, {
      status: req.query.status as string | undefined,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: req.query.participantAgentId as string | undefined,
      assigneeUserId,
      touchedByUserId,
      inboxArchivedByUserId,
      unreadForUserId,
      projectId: (req.query.projectId as string | undefined) ?? (req.query.workContextId as string | undefined),
      parentId: req.query.parentId as string | undefined,
      labelId: req.query.labelId as string | undefined,
      originKind: req.query.originKind as string | undefined,
      originId: req.query.originId as string | undefined,
      missionId: req.query.missionId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" || req.query.includeRoutineExecutions === "1",
      q: req.query.q as string | undefined,
      // [계약] 정확히 "full"인 때만 전체 필드(description 포함)를 돌려준다. 그 외 값·부재는 summary.
      // [이유] 기본 목록 응답이 64.6MB였고 그 87%가 description이었다(첫 화면은 본문을 쓰지 않는다).
      view: req.query.view === "full" ? "full" : "summary",
      limit: parseIssueListLimit(req.query.limit),
      offset: parseNonNegativeIntQuery(req.query.offset),
    });
    res.json(result);
  });

  router.get("/companies/:companyId/issues/:issueId/execution-contract", async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    assertCompanyAccess(req, companyId);
    const result = await executionContractSvc.get(companyId, issueId);
    if (!result) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    res.json(result);
  });

  router.put("/companies/:companyId/issues/:issueId/execution-contract", async (req, res) => {
    const companyId = req.params.companyId as string;
    const issueId = req.params.issueId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }

    const result = await executionContractSvc.put(companyId, issueId, req.body);
    if (result.kind === "not_found") {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (result.kind === "conflict") {
      res.status(409).json({ error: result.reason, ...(result.runId ? { runId: result.runId } : {}) });
      return;
    }
    if (result.kind === "invalid") {
      res.status(422).json({ error: "Execution contract validation failed", ...result.response });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue_execution_contract.updated",
      entityType: "issue",
      entityId: issueId,
      details: { contentHash: result.contentHash, executionMode: "standalone", version: 2 },
    });
    res.json(result.response);
  });

  router.get("/companies/:companyId/work-items", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const assigneeUserFilterRaw = req.query.assigneeUserId as string | undefined;
    const touchedByUserFilterRaw = req.query.touchedByUserId as string | undefined;
    const inboxArchivedByUserFilterRaw = req.query.inboxArchivedByUserId as string | undefined;
    const unreadForUserFilterRaw = req.query.unreadForUserId as string | undefined;
    const assigneeUserId = assigneeUserFilterRaw === "me" && req.actor.type === "board" ? req.actor.userId : assigneeUserFilterRaw;
    const touchedByUserId = touchedByUserFilterRaw === "me" && req.actor.type === "board" ? req.actor.userId : touchedByUserFilterRaw;
    const inboxArchivedByUserId = inboxArchivedByUserFilterRaw === "me" && req.actor.type === "board" ? req.actor.userId : inboxArchivedByUserFilterRaw;
    const unreadForUserId = unreadForUserFilterRaw === "me" && req.actor.type === "board" ? req.actor.userId : unreadForUserFilterRaw;
    if (assigneeUserFilterRaw === "me" && (!assigneeUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "assigneeUserId=me requires board authentication" });
      return;
    }
    if (touchedByUserFilterRaw === "me" && (!touchedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "touchedByUserId=me requires board authentication" });
      return;
    }
    if (inboxArchivedByUserFilterRaw === "me" && (!inboxArchivedByUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "inboxArchivedByUserId=me requires board authentication" });
      return;
    }
    if (unreadForUserFilterRaw === "me" && (!unreadForUserId || req.actor.type !== "board")) {
      res.status(403).json({ error: "unreadForUserId=me requires board authentication" });
      return;
    }
    const result = await svc.list(companyId, {
      status: req.query.status as string | undefined,
      assigneeAgentId: req.query.assigneeAgentId as string | undefined,
      participantAgentId: req.query.participantAgentId as string | undefined,
      assigneeUserId,
      touchedByUserId,
      inboxArchivedByUserId,
      unreadForUserId,
      projectId: (req.query.projectId as string | undefined) ?? (req.query.workContextId as string | undefined),
      parentId: (req.query.parentId as string | undefined) ?? (req.query.parentWorkItemId as string | undefined),
      labelId: req.query.labelId as string | undefined,
      originKind: req.query.originKind as string | undefined,
      originId: req.query.originId as string | undefined,
      includeRoutineExecutions:
        req.query.includeRoutineExecutions === "true" || req.query.includeRoutineExecutions === "1",
      q: req.query.q as string | undefined,
    });
    res.json(
      result.map((issue) => ({
        ...issue,
        workContextId: issue.projectId,
        workContextSpaceId: issue.projectWorkspaceId,
        parentWorkItemId: issue.parentId,
        executionContextId: issue.executionWorkspaceId,
        workItemNumber: issue.issueNumber,
      })),
    );
  });

  router.get("/companies/:companyId/labels", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.listLabels(companyId);
    res.json(result);
  });

  router.post("/companies/:companyId/labels", validate(createIssueLabelSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    const label = await svc.createLabel(companyId, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "label.created",
      entityType: "label",
      entityId: label.id,
      details: { name: label.name, color: label.color },
    });
    res.status(201).json(label);
  });

  router.delete("/labels/:labelId", async (req, res) => {
    const labelId = req.params.labelId as string;
    const existing = await svc.getLabelById(labelId);
    if (!existing) {
      res.status(404).json({ error: "Label not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const removed = await svc.deleteLabel(labelId);
    if (!removed) {
      res.status(404).json({ error: "Label not found" });
      return;
    }
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: removed.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "label.deleted",
      entityType: "label",
      entityId: removed.id,
      details: { name: removed.name, color: removed.color },
    });
    res.json(removed);
  });

  router.get("/issues/:id/runs", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const result = await activitySvc.runsForIssue(issue.companyId, issue.id, {
      limit: parseIssueRunListLimit(req.query.limit),
      offset: parseNonNegativeIntQuery(req.query.offset),
    });
    res.json(result);
  });

  router.get("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const [{ project, goal }, ancestors, mentionedProjectIds, documentPayload] = await Promise.all([
      resolveIssueProjectAndGoal(issue),
      svc.getAncestors(issue.id),
      svc.findMentionedProjectIds(issue.id),
      documentsSvc.getIssueDocumentPayload(issue),
    ]);
    const mentionedProjects = mentionedProjectIds.length > 0
      ? await projectsSvc.listByIds(issue.companyId, mentionedProjectIds)
      : [];
    const currentExecutionWorkspace = issue.executionWorkspaceId
      ? await executionWorkspacesSvc.getById(issue.executionWorkspaceId)
      : null;
    const workProducts = await workProductsSvc.listForIssue(issue.id);
    // [approval-waiting marker] 상세 응답에 파생 필드 부착 — 저장 아님, 조회 시점 조인 계산.
    const approvalWait = await safeMarkerForIssue(db, issue.id);
    res.json({
      ...issue,
      waitingOnOperatorApproval: approvalWait,
      goalId: goal?.id ?? issue.goalId,
      ancestors,
      ...documentPayload,
      project: project ?? null,
      goal: goal ?? null,
      mentionedProjects,
      currentExecutionWorkspace,
      workProducts,
    });
  });

  router.get("/issues/:id/heartbeat-context", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);

    const wakeCommentId =
      typeof req.query.wakeCommentId === "string" && req.query.wakeCommentId.trim().length > 0
        ? req.query.wakeCommentId.trim()
        : null;

    const [{ project, goal }, ancestors, commentCursor, wakeComment] = await Promise.all([
      resolveIssueProjectAndGoal(issue),
      svc.getAncestors(issue.id),
      svc.getCommentCursor(issue.id),
      wakeCommentId ? svc.getComment(wakeCommentId) : null,
    ]);
    const fileViews = await buildContextSafeFileViews({
      text: wakeComment && wakeComment.issueId === issue.id ? wakeComment.body : null,
      workspaceCwd: project?.primaryWorkspace?.cwd ?? null,
      workspaceId: project?.primaryWorkspace?.id ?? null,
    });

    res.json({
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        status: issue.status,
        priority: issue.priority,
        projectId: issue.projectId,
        goalId: goal?.id ?? issue.goalId,
        parentId: issue.parentId,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        updatedAt: issue.updatedAt,
      },
      ancestors: ancestors.map((ancestor) => ({
        id: ancestor.id,
        identifier: ancestor.identifier,
        title: ancestor.title,
        status: ancestor.status,
        priority: ancestor.priority,
      })),
      project: project
        ? {
            id: project.id,
            name: project.name,
            status: project.status,
            targetDate: project.targetDate,
          }
        : null,
      goal: goal
        ? {
            id: goal.id,
            title: goal.title,
            status: goal.status,
            level: goal.level,
            parentId: goal.parentId,
          }
        : null,
      commentCursor,
      fileViews,
      wakeComment:
        wakeComment && wakeComment.issueId === issue.id
          ? wakeComment
          : null,
    });
  });

  registerIssueWorkProductListRoute(router, { db, svc, access, workProductsSvc });

  registerIssueDocumentRoutes(router, { db, svc, access, documentsSvc });

  registerIssueWorkProductMutationRoutes(router, { db, svc, access, workProductsSvc });

  router.post("/issues/:id/read", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return;
    }
    const readState = await svc.markRead(issue.companyId, issue.id, req.actor.userId, new Date());
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.read_marked",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId, lastReadAt: readState.lastReadAt },
    });
    res.json(readState);
  });

  router.post("/issues/:id/inbox-archive", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return;
    }
    const archiveState = await svc.archiveInbox(issue.companyId, issue.id, req.actor.userId, new Date());
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.inbox_archived",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId, archivedAt: archiveState.archivedAt },
    });
    res.json(archiveState);
  });

  router.delete("/issues/:id/inbox-archive", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    if (req.actor.type !== "board") {
      res.status(403).json({ error: "Board authentication required" });
      return;
    }
    if (!req.actor.userId) {
      res.status(403).json({ error: "Board user context required" });
      return;
    }
    const removed = await svc.unarchiveInbox(issue.companyId, issue.id, req.actor.userId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.inbox_unarchived",
      entityType: "issue",
      entityId: issue.id,
      details: { userId: req.actor.userId },
    });
    res.json(removed ?? { ok: true });
  });

  router.get("/issues/:id/approvals", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const approvals = await issueApprovalsSvc.listApprovalsForIssue(id);
    res.json(approvals);
  });

  router.post("/issues/:id/approvals", validate(linkIssueApprovalSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId))) return;

    const actor = getActorInfo(req);
    await issueApprovalsSvc.link(id, req.body.approvalId, {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
    });

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.approval_linked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId: req.body.approvalId },
    });

    const approvals = await issueApprovalsSvc.listApprovalsForIssue(id);
    res.status(201).json(approvals);
  });

  router.delete("/issues/:id/approvals/:approvalId", async (req, res) => {
    const id = req.params.id as string;
    const approvalId = req.params.approvalId as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (!(await assertCanManageIssueApprovalLinks(req, res, issue.companyId))) return;

    await issueApprovalsSvc.unlink(id, approvalId);

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.approval_unlinked",
      entityType: "issue",
      entityId: issue.id,
      details: { approvalId },
    });

    res.json({ ok: true });
  });

  router.post("/companies/:companyId/issues", validate(createIssueSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    if (req.body.assigneeAgentId || req.body.assigneeUserId) {
      await assertCanAssignTasks(req, companyId, { projectId: req.body.projectId ?? null, agentId: req.body.assigneeAgentId ?? null });
    }

    const actor = getActorInfo(req);
    const issue = await svc.create(companyId, {
      ...req.body,
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });

    await applyIssueCreatedSideEffects({
      db,
      heartbeat,
      issue,
      actor,
      contextSource: "issue.create",
    });

    res.status(201).json({
      ...issue,
      workContextId: issue.projectId,
      workContextSpaceId: issue.projectWorkspaceId,
      parentWorkItemId: issue.parentId,
      executionContextId: issue.executionWorkspaceId,
      workItemNumber: issue.issueNumber,
    });
  });

  router.post("/companies/:companyId/work-items", validate(createWorkItemSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    if (req.body.assigneeAgentId || req.body.assigneeUserId) {
      await assertCanAssignTasks(req, companyId, { projectId: req.body.projectId ?? null, agentId: req.body.assigneeAgentId ?? null });
    }
    const actor = getActorInfo(req);
    const issue = await svc.create(companyId, {
      ...req.body,
      createdByAgentId: actor.agentId,
      createdByUserId: actor.actorType === "user" ? actor.actorId : null,
    });
    await applyIssueCreatedSideEffects({
      db,
      heartbeat,
      issue,
      actor,
      contextSource: "issue.create",
    });
    res.status(201).json(issue);
  });

  router.patch("/issues/:id", hermesOpsMutationGuard("issue.status.patch"), validate(updateIssueSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const assigneeWillChange =
      (req.body.assigneeAgentId !== undefined && req.body.assigneeAgentId !== existing.assigneeAgentId) ||
      (req.body.assigneeUserId !== undefined && req.body.assigneeUserId !== existing.assigneeUserId);

    const isAgentReturningIssueToCreator =
      req.actor.type === "agent" &&
      !!req.actor.agentId &&
      existing.assigneeAgentId === req.actor.agentId &&
      req.body.assigneeAgentId === null &&
      typeof req.body.assigneeUserId === "string" &&
      !!existing.createdByUserId &&
      req.body.assigneeUserId === existing.createdByUserId;

    if (assigneeWillChange) {
      if (!isAgentReturningIssueToCreator) {
        await assertCanAssignTasks(req, existing.companyId, {
          projectId: req.body.projectId !== undefined ? req.body.projectId : existing.projectId,
          agentId: req.body.assigneeAgentId !== undefined ? req.body.assigneeAgentId : existing.assigneeAgentId,
        });
      }
    }
    if (req.body.assigneeAgentId !== undefined && req.body.assigneeAgentId !== existing.assigneeAgentId) {
      const contractValidation = await executionContractSvc.validateAssigneeChange(
        existing.companyId,
        existing.id,
        req.body.assigneeAgentId,
      );
      if (contractValidation && contractValidation.blockers.length > 0) {
        res.status(409).json({ error: "execution_contract_assignee_invalid", blockers: contractValidation.blockers });
        return;
      }
    }
    if (
      req.actor.type === "agent" &&
      req.body.status === "in_progress" &&
      existing.status !== "in_progress"
    ) {
      res.status(409).json({
        error: "Agents must use checkout to move an issue into in_progress",
      });
      return;
    }
    if (!(await assertAgentRunCheckoutOwnership(req, res, existing))) return;

    const actor = getActorInfo(req);
    if (req.body.reopen === true && existing.status === "cancelled") {
      res.status(409).json({ error: "Cancelled issues cannot be reopened by comment; create a new issue or recovery issue instead" });
      return;
    }

    const isClosed = existing.status === "done" || existing.status === "cancelled";
    const { comment: commentBody, reopen: reopenRequested, hiddenAt: hiddenAtRaw, ...updateFields } = req.body;
    if (hiddenAtRaw !== undefined) {
      updateFields.hiddenAt = hiddenAtRaw ? new Date(hiddenAtRaw) : null;
    }
    if (commentBody && reopenRequested === true && isClosed && updateFields.status === undefined) {
      updateFields.status = "todo";
    }
    let issue: Awaited<ReturnType<typeof svc.update>>;
    // A companion comment/reopen is a second write after this status update, so withhold the terminal-mission waiver unless a board operator is making a pure terminal close with only its closing comment.
    const hasCompanionWrite = Boolean(commentBody) || reopenRequested === true;
    const terminalClose = updateFields.status === "done" || updateFields.status === "cancelled";
    const boardTerminalCloseWithComment = req.actor.type === "board" && terminalClose && Boolean(commentBody) && reopenRequested !== true;
    try {
      issue = await svc.update(id, {
        ...updateFields,
        workflowSyncSource: "issues_route",
        ...(hasCompanionWrite && terminalClose && !boardTerminalCloseWithComment ? { disallowTerminalClose: true } : {}),
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 422) {
        logger.warn(
          {
            issueId: id,
            companyId: existing.companyId,
            assigneePatch: {
              assigneeAgentId:
                req.body.assigneeAgentId === undefined ? "__omitted__" : req.body.assigneeAgentId,
              assigneeUserId:
                req.body.assigneeUserId === undefined ? "__omitted__" : req.body.assigneeUserId,
            },
            currentAssignee: {
              assigneeAgentId: existing.assigneeAgentId,
              assigneeUserId: existing.assigneeUserId,
            },
            error: err.message,
            details: err.details,
          },
          "issue update rejected with 422",
        );
      }
      throw err;
    }
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    if (updateFields.status === "done" && existing.status !== "done" && actor.runId) {
      await autoResealStaleProducerWorkProductsOnDone(db, {
        companyId: issue.companyId,
        issueId: issue.id,
        heartbeatRunId: actor.runId,
      });
    }
    if (
      typeof updateFields.status === "string" &&
      updateFields.status !== existing.status &&
      (updateFields.status === "done" || updateFields.status === "blocked" || updateFields.status === "cancelled")
    ) {
      await heartbeat.finalizeLinkedRunsForIssueStatus({
        issueId: issue.id,
        companyId: issue.companyId,
        status: updateFields.status,
        linkedRunIds: [existing.checkoutRunId, existing.executionRunId, actor.runId],
        ...(updateFields.status === "blocked" && actor.actorType === "agent" && actor.runId
          ? { excludeRunId: actor.runId }
          : {}),
      });
    }
    await workflowsSvc.syncRunStatusForIssue(db, issue.id, "issues_route");

    if (actor.runId) {
      await heartbeat.reportRunActivity(actor.runId).catch((err) =>
        logger.warn({ err, runId: actor.runId }, "failed to clear detached run warning after issue activity"));
    }

    // Build activity details with previous values for changed fields
    const previous: Record<string, unknown> = {};
    for (const key of Object.keys(updateFields)) {
      if (key in existing && (existing as Record<string, unknown>)[key] !== (updateFields as Record<string, unknown>)[key]) {
        previous[key] = (existing as Record<string, unknown>)[key];
      }
    }

    const hasFieldChanges = Object.keys(previous).length > 0;
    if (previous.status !== undefined && issue.status !== existing.status) {
      await syncSrbSourceIssueStatus({
        db,
        issueId: issue.id,
        status: issue.status,
      });
    }
    const reopened =
      commentBody &&
      reopenRequested === true &&
      isClosed &&
      previous.status !== undefined &&
      issue.status === "todo";
    const reopenFromStatus = reopened ? existing.status : null;
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        ...updateFields,
        identifier: issue.identifier,
        ...(commentBody ? { source: "comment" } : {}),
        ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus } : {}),
        _previous: hasFieldChanges ? previous : undefined,
      },
    });

    if (typeof updateFields.status === "string" && updateFields.status !== existing.status) {
      await auditMaintenanceActionMismatch({
        actor,
        issue: existing,
        attemptedAction: "issue.patch",
        attemptedStatus: updateFields.status,
        attemptedComment: commentBody,
      });
    }

    let comment = null;
    if (commentBody) {
      comment = await svc.addComment(id, commentBody, {
        agentId: actor.agentId ?? undefined,
        userId: actor.actorType === "user" ? actor.actorId : undefined,
        enqueuePlanQaWakeup,
        ...(boardTerminalCloseWithComment ? { allowTerminalClose: true } : {}),
      });

      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: issue.id,
        details: {
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          identifier: issue.identifier,
          issueTitle: issue.title,
          ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus, source: "comment" } : {}),
          ...(hasFieldChanges ? { updated: true } : {}),
        },
      });
    }

    const assigneeChanged = assigneeWillChange;
    const statusChangedFromBacklog =
      existing.status === "backlog" &&
      issue.status !== "backlog" &&
      req.body.status !== undefined;
    const statusChangedToRunnable =
      existing.status !== issue.status &&
      req.body.status !== undefined &&
      issue.assigneeAgentId &&
      (issue.status === "todo" || issue.status === "in_progress");

    // Merge all wakeups from this update into one enqueue per agent to avoid duplicate runs.
    void (async () => {
      const wakeups = new Map<string, Parameters<typeof heartbeat.wakeup>[1]>();
      const issueWakeContext = await buildIssueWakeContext(issue, "issue.update");
      const issueWakePayload = {
        issueId: issue.id,
        ...(issue.missionId ? { missionId: issue.missionId } : {}),
        ...(typeof issueWakeContext.workflowRunId === "string" ? { workflowRunId: issueWakeContext.workflowRunId } : {}),
        ...(typeof issueWakeContext.stepId === "string" ? { stepId: issueWakeContext.stepId } : {}),
      };

      if (assigneeChanged && issue.assigneeAgentId && issue.status !== "backlog") {
        wakeups.set(issue.assigneeAgentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { ...issueWakePayload, mutation: "update" },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: issueWakeContext,
        });
      }

      if (!assigneeChanged && (statusChangedFromBacklog || statusChangedToRunnable) && issue.assigneeAgentId) {
        wakeups.set(issue.assigneeAgentId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_status_changed",
          payload: { ...issueWakePayload, mutation: "update" },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: { ...issueWakeContext, source: "issue.status_change" },
        });
      }

      if (commentBody && comment) {
        let mentionedIds: string[] = [];
        try {
          mentionedIds = await svc.findMentionedAgents(issue.companyId, commentBody);
        } catch (err) {
          logger.warn({ err, issueId: id }, "failed to resolve @-mentions");
        }

        for (const mentionedId of mentionedIds) {
          if (wakeups.has(mentionedId)) continue;
          if (actor.actorType === "agent" && actor.actorId === mentionedId) continue;
          wakeups.set(mentionedId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_comment_mentioned",
            payload: { ...issueWakePayload, issueId: id, commentId: comment.id },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              ...issueWakeContext,
              issueId: id,
              taskId: id,
              commentId: comment.id,
              wakeCommentId: comment.id,
              wakeReason: "issue_comment_mentioned",
              source: "comment.mention",
            },
          });
        }
      }

      for (const [agentId, wakeup] of wakeups.entries()) {
        heartbeat
          .wakeup(agentId, wakeup)
          .catch((err) => logger.warn({ err, issueId: issue.id, agentId }, "failed to wake agent on issue update"));
      }
    })();

    res.json({ ...issue, comment });
  });

  router.delete("/issues/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const attachments = await svc.listAttachments(id);

    const issue = await svc.remove(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }

    for (const attachment of attachments) {
      try {
        await storage.deleteObject(attachment.companyId, attachment.objectKey);
      } catch (err) {
        logger.warn({ err, issueId: id, attachmentId: attachment.id }, "failed to delete attachment object during issue delete");
      }
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.deleted",
      entityType: "issue",
      entityId: issue.id,
    });

    res.json(issue);
  });

  router.post("/issues/:id/checkout", validate(checkoutIssueSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, issue.companyId);

    if (issue.projectId) {
      const project = await projectsSvc.getById(issue.projectId);
      if (project?.pausedAt) {
        res.status(409).json({
          error:
            project.pauseReason === "budget"
              ? "Project is paused because its budget hard-stop was reached"
              : "Project is paused",
        });
        return;
      }
    }

    if (req.actor.type === "agent" && req.actor.agentId !== req.body.agentId) {
      res.status(403).json({ error: "Agent can only checkout as itself" });
      return;
    }

    const checkoutRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !checkoutRunId) return;
    // [수정시 영향] checkout run 은 실제 실행 중(running, started) 이어야 한다.
    // queued(startedAt=null, 시작 안 된) run 이 checkout 하면 run 실행 없이 issue 가
    // in_progress 로 점유되는 가짜 할당이 생긴다. queued run 은 거부한다.
    if (checkoutRunId) {
      const checkoutRunRows = await db
        .select({ status: heartbeatRuns.status, agentId: heartbeatRuns.agentId })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, checkoutRunId))
        .limit(1);
      const runRow = checkoutRunRows[0];
      if (!runRow || runRow.status !== "running" || runRow.agentId !== req.body.agentId) {
        res.status(409).json({
          error: "Checkout requires a live running heartbeat run for this agent",
          runStatus: runRow?.status ?? null,
        });
        return;
      }
    }
    const updated = await svc.checkout(id, req.body.agentId, req.body.expectedStatuses, checkoutRunId);
    const actor = getActorInfo(req);
    await workflowsSvc.syncRunStatusForIssue(db, updated.id, "issues_route");

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.checked_out",
      entityType: "issue",
      entityId: issue.id,
      details: { agentId: req.body.agentId },
    });

    if (
      shouldWakeAssigneeOnCheckout({
        actorType: req.actor.type,
        actorAgentId: req.actor.type === "agent" ? req.actor.agentId ?? null : null,
        checkoutAgentId: req.body.agentId,
        checkoutRunId,
      })
    ) {
      void heartbeat
        .wakeup(req.body.agentId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_checked_out",
          payload: { issueId: issue.id, mutation: "checkout" },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: { issueId: issue.id, source: "issue.checkout" },
        })
        .catch((err) => logger.warn({ err, issueId: issue.id }, "failed to wake assignee on issue checkout"));
    }

    res.json(updated);
  });

  router.post("/issues/:id/release", async (req, res) => {
    const id = req.params.id as string;
    const existing = await svc.getById(id);
    if (!existing) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    if (!(await assertAgentRunCheckoutOwnership(req, res, existing))) return;
    const actorRunId = requireAgentRunId(req, res);
    if (req.actor.type === "agent" && !actorRunId) return;

    const released = await svc.release(
      id,
      req.actor.type === "agent" ? req.actor.agentId : undefined,
      actorRunId,
    );
    if (!released) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await workflowsSvc.syncRunStatusForIssue(db, released.id, "issues_route");

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: released.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.released",
      entityType: "issue",
      entityId: released.id,
    });

    res.json(released);
  });

  router.get("/issues/:id/comments", async (req, res) => {
    const id = req.params.id as string;
    const afterCommentId =
      typeof req.query.after === "string" && req.query.after.trim().length > 0
        ? req.query.after.trim()
        : typeof req.query.afterCommentId === "string" && req.query.afterCommentId.trim().length > 0
          ? req.query.afterCommentId.trim()
          : null;
    const order =
      typeof req.query.order === "string" && req.query.order.trim().toLowerCase() === "asc"
        ? "asc"
        : "desc";
    const limitRaw =
      typeof req.query.limit === "string" && req.query.limit.trim().length > 0
        ? Number(req.query.limit)
        : null;
    const limit =
      limitRaw && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(Math.floor(limitRaw), MAX_ISSUE_COMMENT_LIMIT)
        : null;
    const commentsPromise = svc.listComments(id, { afterCommentId, order, limit });
    void commentsPromise.catch(() => undefined);
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    res.json(await commentsPromise);
  });

  router.get("/issues/:id/comments/:commentId", async (req, res) => {
    const id = req.params.id as string;
    const commentId = req.params.commentId as string;
    const commentPromise = svc.getComment(commentId);
    void commentPromise.catch(() => undefined);
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const comment = await commentPromise;
    if (!comment || comment.issueId !== id) {
      res.status(404).json({ error: "Comment not found" });
      return;
    }
    res.json(comment);
  });

  router.post("/issues/:id/comments", validate(addIssueCommentSchema), async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, issue.companyId);
    if (!(await assertAgentRunCheckoutOwnership(req, res, issue))) return;

    const actor = getActorInfo(req);
    const reopenRequested = req.body.reopen === true;
    const interruptRequested = req.body.interrupt === true;
    if (reopenRequested && issue.status === "cancelled") {
      res.status(409).json({ error: "Cancelled issues cannot be reopened by comment; create a new issue or recovery issue instead" });
      return;
    }

    const isClosed = issue.status === "done" || issue.status === "cancelled";
    let reopened = false;
    let reopenFromStatus: string | null = null;
    let interruptedRunId: string | null = null;
    let currentIssue = issue;

    if (reopenRequested && isClosed) {
      const reopenedIssue = await svc.update(id, { status: "todo", workflowSyncSource: "issues_route" });
      if (!reopenedIssue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      reopened = true;
      reopenFromStatus = issue.status;
      currentIssue = reopenedIssue;
      await syncSrbSourceIssueStatus({
        db,
        issueId: currentIssue.id,
        status: currentIssue.status,
      });

      await logActivity(db, {
        companyId: currentIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.updated",
        entityType: "issue",
        entityId: currentIssue.id,
        details: {
          status: "todo",
          reopened: true,
          reopenedFrom: reopenFromStatus,
          source: "comment",
          identifier: currentIssue.identifier,
        },
      });
    }

    if (interruptRequested) {
      if (req.actor.type !== "board") {
        res.status(403).json({ error: "Only board users can interrupt active runs from issue comments" });
        return;
      }

      let runToInterrupt = currentIssue.executionRunId
        ? await heartbeat.getRun(currentIssue.executionRunId)
        : null;

      if (
        (!runToInterrupt || runToInterrupt.status !== "running") &&
        currentIssue.assigneeAgentId
      ) {
        const activeRun = await heartbeat.getActiveRunForAgent(currentIssue.assigneeAgentId);
        const activeIssueId =
          activeRun?.issueId ??
          (activeRun &&
            activeRun.contextSnapshot &&
            typeof activeRun.contextSnapshot === "object" &&
            typeof (activeRun.contextSnapshot as Record<string, unknown>).issueId === "string"
            ? ((activeRun.contextSnapshot as Record<string, unknown>).issueId as string)
            : null);
        if (activeRun && activeRun.status === "running" && activeIssueId === currentIssue.id) {
          runToInterrupt = activeRun;
        }
      }

      if (runToInterrupt && runToInterrupt.status === "running") {
        const cancelled = await heartbeat.cancelRun(runToInterrupt.id);
        if (cancelled) {
          interruptedRunId = cancelled.id;
          await logActivity(db, {
            companyId: cancelled.companyId,
            actorType: actor.actorType,
            actorId: actor.actorId,
            agentId: actor.agentId,
            runId: actor.runId,
            action: "heartbeat.cancelled",
            entityType: "heartbeat_run",
            entityId: cancelled.id,
            details: { agentId: cancelled.agentId, source: "issue_comment_interrupt", issueId: currentIssue.id },
          });
        }
      }
    }

    const comment = await svc.addComment(id, req.body.body, {
      agentId: actor.agentId ?? undefined,
      userId: actor.actorType === "user" ? actor.actorId : undefined,
      enqueuePlanQaWakeup,
    });

    // Operator interrupt inbox: a user comment on an issue with an active
    // (queued/running) run drops a file the pi_local adapter polls mid-run,
    // so the operator's message reaches the live session instead of waiting
    // for the next wake prompt. Best-effort — never blocks comment creation.
    const interruptDelivery = actor.actorType === "user"
      ? deliverOperatorInterruptForIssueComment({
        db,
        companyId: currentIssue.companyId,
        issueId: currentIssue.id,
        commentId: comment.id,
        body: comment.body,
        createdAt: comment.createdAt ?? null,
      }).catch((err) =>
        logger.warn({ err, issueId: currentIssue.id, commentId: comment.id }, "failed to deliver operator interrupt for issue comment"))
      : Promise.resolve();
    const runActivity = actor.runId
      ? heartbeat.reportRunActivity(actor.runId).catch((err) =>
        logger.warn({ err, runId: actor.runId }, "failed to clear detached run warning after issue comment"))
      : Promise.resolve();
    const activityResults = await Promise.allSettled([
      interruptDelivery,
      runActivity,
      logActivity(db, {
        companyId: currentIssue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: currentIssue.id,
        details: {
          commentId: comment.id,
          bodySnippet: comment.body.slice(0, 120),
          identifier: currentIssue.identifier,
          issueTitle: currentIssue.title,
          ...(reopened ? { reopened: true, reopenedFrom: reopenFromStatus, source: "comment" } : {}),
          ...(interruptedRunId ? { interruptedRunId } : {}),
        },
      }),
    ]);
    const activityResult = activityResults[2];
    if (activityResult.status === "rejected") throw activityResult.reason;

    // Merge all wakeups from this comment into one enqueue per agent to avoid duplicate runs.
    void (async () => {
      const wakeups = new Map<string, Parameters<typeof heartbeat.wakeup>[1]>();
      const issueWakeContext = await buildIssueWakeContext(currentIssue, "issue.comment");
      const issueWakePayload = {
        issueId: currentIssue.id,
        ...(currentIssue.missionId ? { missionId: currentIssue.missionId } : {}),
        ...(typeof issueWakeContext.workflowRunId === "string" ? { workflowRunId: issueWakeContext.workflowRunId } : {}),
        ...(typeof issueWakeContext.stepId === "string" ? { stepId: issueWakeContext.stepId } : {}),
      };
      const assigneeId = currentIssue.assigneeAgentId;
      const actorIsAgent = actor.actorType === "agent";
      const selfComment = actorIsAgent && actor.actorId === assigneeId;
      const skipWake = selfComment || isClosed;
      if (assigneeId && (reopened || !skipWake)) {
        if (reopened) {
          wakeups.set(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_reopened_via_comment",
            payload: {
              ...issueWakePayload,
              commentId: comment.id,
              reopenedFrom: reopenFromStatus,
              mutation: "comment",
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              ...issueWakeContext,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: "issue.comment.reopen",
              wakeReason: "issue_reopened_via_comment",
              reopenedFrom: reopenFromStatus,
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        } else {
          wakeups.set(assigneeId, {
            source: "automation",
            triggerDetail: "system",
            reason: "issue_commented",
            payload: {
              ...issueWakePayload,
              commentId: comment.id,
              mutation: "comment",
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
            requestedByActorType: actor.actorType,
            requestedByActorId: actor.actorId,
            contextSnapshot: {
              ...issueWakeContext,
              commentId: comment.id,
              wakeCommentId: comment.id,
              source: "issue.comment",
              wakeReason: "issue_commented",
              ...(interruptedRunId ? { interruptedRunId } : {}),
            },
          });
        }
      }

      let mentionedIds: string[] = [];
      try {
        mentionedIds = await svc.findMentionedAgents(issue.companyId, req.body.body);
      } catch (err) {
        logger.warn({ err, issueId: id }, "failed to resolve @-mentions");
      }

      for (const mentionedId of mentionedIds) {
        if (wakeups.has(mentionedId)) continue;
        if (actorIsAgent && actor.actorId === mentionedId) continue;
        wakeups.set(mentionedId, {
          source: "automation",
          triggerDetail: "system",
          reason: "issue_comment_mentioned",
          payload: { ...issueWakePayload, issueId: id, commentId: comment.id },
          requestedByActorType: actor.actorType,
          requestedByActorId: actor.actorId,
          contextSnapshot: {
            ...issueWakeContext,
            issueId: id,
            taskId: id,
            commentId: comment.id,
            wakeCommentId: comment.id,
            wakeReason: "issue_comment_mentioned",
            source: "comment.mention",
          },
        });
      }

      for (const [agentId, wakeup] of wakeups.entries()) {
        heartbeat
          .wakeup(agentId, wakeup)
          .catch((err) => logger.warn({ err, issueId: currentIssue.id, agentId }, "failed to wake agent on issue comment"));
      }
    })();

    res.status(201).json(comment);
  });

  registerIssueAttachmentRoutes(router, { db, storage, svc, access });

  /**
   * POST /issues/:id/owner-action/complete-with-handback
   *
   * Owner-action(mission_main_executor_unblock) 이슈를 source wakeup queue materialization과 함께 완료.
   * 일반 PATCH done 대신 이 route를 사용하면 source(originId) 향 wakeup이 생성되고 guard가 통과된다.
   */
  router.post("/issues/:id/owner-action/complete-with-handback", async (req, res) => {
    const id = req.params.id as string;
    const issue = await svc.getById(id);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    await assertCompanyWriteAccess(access, req, issue.companyId);
    if (issue.originKind !== "mission_main_executor_unblock") {
      res.status(422).json({ error: "This route is only for mission_main_executor_unblock issues" });
      return;
    }
    if (
      req.actor.type === "agent" &&
      (issue.status !== "in_progress" || issue.assigneeAgentId !== req.actor.agentId)
    ) {
      res.status(403).json({ error: "Only the checked-out assignee may complete an owner-action handback" });
      return;
    }
    // [peer review] generic PATCH done과 동일한 checkout ownership 게이트(agent 통과/board 통과).
    if (!(await assertAgentRunCheckoutOwnership(req, res, issue))) return;

    const actor = getActorInfo(req);
    const result = await completeUnblockActionWithSourceHandback(db, {
      unblockIssueId: id,
      companyId: issue.companyId,
      actor: { agentId: req.actor.agentId ?? null, userId: req.actor.userId ?? null },
      workflowSyncSource: "issues_route",
    });

    const updated = await svc.getById(id);

    // [peer review] generic PATCH done 대체 경로이므로 동일한 closeout side effects 실행.
    if (updated && updated.status === "done" && issue.status !== "done") {
      await heartbeat.finalizeLinkedRunsForIssueStatus({
        issueId: id,
        companyId: issue.companyId,
        status: "done",
        linkedRunIds: [issue.checkoutRunId, issue.executionRunId, actor.runId],
      });
    }
    await workflowsSvc.syncRunStatusForIssue(db, id, "issues_route");
    if (actor.runId) {
      await heartbeat.reportRunActivity(actor.runId).catch((err) =>
        logger.warn({ err, runId: actor.runId }, "failed to clear detached run warning after owner-action completion"));
    }

    await logActivity(db, {
      companyId: issue.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.owner_action_completed_with_handback",
      entityType: "issue",
      entityId: id,
      details: {
        sourceIssueId: issue.originId,
        wakeupRequestId: result.wakeupRequestId,
        identifier: issue.identifier,
      },
    });

    res.json({
      ownerActionIssueId: id,
      status: updated?.status ?? null,
      sourceIssueId: issue.originId,
      wakeupRequestId: result.wakeupRequestId,
    });
  });

  return router;
}
