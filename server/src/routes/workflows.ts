import { Router, type Request, type Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  agents, issues, labels, projects, workflowRuns, workflowStepRuns,
  workflowWebhookConfigs, workflowWebhookDeliveries,
} from "@paperclipai/db";
import { and, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import {
  cancelWorkflowRunSchema,
  createWorkflowDefinitionSchema,
  manualCompleteWorkflowIssueSchema,
  rebindProducerProvenanceSchema,
  resumeWorkflowRunSchema,
  triggerWorkflowRunSchema,
  updateWorkflowDefinitionSchema,
  workflowToolGrantSchema,
  workflowWebhookDisableResponseSchema,
  workflowWebhookEnableResponseSchema,
  workflowWebhookStatusResponseSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { hermesOpsMutationGuard } from "../middleware/hermes-ops-mutation-guard.js";
import { logActivity } from "../services/activity-log.js";
import {
  CONFIG_HYGIENE_WARNINGS_HEADER,
  collectWorkflowAuthoringWarnings,
  type ConfigHygieneWarning,
} from "../services/config-hygiene-warnings.js";
import { issueService } from "../services/issues.js";
import { missionService } from "../services/missions.js";
import { safeMarkerForWorkflowRun } from "../services/operator-approval-wait.js";
import { workProductService } from "../services/work-products.js";
import { retryIssueLessToolWorkflowStep, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { cancelMissionWorkflowRuns } from "../services/workflow/workflow-cancellation.js";
import { type WorkflowDefinitionStepWarning } from "../services/workflow/definition-step-validation.js";
import {
  findWorkflowDefinitionStepWarningsWithNodeFallback,
  summarizeDefinitionStepWarningsWithNodeFallback,
} from "../services/workflow/workflow-core-client-s8c.js";
import { lintWorkflowDefinitionSelectors } from "../services/workflow/workflow-definition-selector-lint.js";
import { PRODUCER_REBIND_ELIGIBLE_DISPATCH_ERRORS, consumerDependsOnProducer, rebindOrPromoteProducerProvenance } from "../services/workflow/producer-provenance-rebind.js";
import { WorkflowRunInputValidationError } from "../services/workflow/run-input-normalization.js";
import { enableQaCapAcceptanceForCompany } from "../services/workflow/qa-cap-acceptance-rollout.js";
import { parseWorkflowRunListQuery } from "../services/workflow/workflow-run-list-pagination.js";
import { workflowService } from "../services/workflow/engine.js";
import { isCheckpointModelEnabledForMission } from "../services/workflow/checkpoint-model-flag.js";
import { rerunCheckpointStep } from "../services/workflow/checkpoint-coarse-recovery.js";
import { loadExecutionDefinition } from "../services/workflow/execution-definition.js";
import { attachStepRunHumanWaitDecisions } from "../services/workflow/step-run-decision-overlay.js";
import { buildWorkflowRunHarnessSummary } from "../services/workflow/harness-summary.js";
import {
  generateWebhookSecret,
  webhookSecretLast4,
  workflowWebhookSecretRef,
} from "../services/workflow/workflow-webhook.js";
import { secretService } from "../services/secrets.js";
import {
  grantWorkflowToolToAgent,
  listWorkflowToolCatalog,
  revokeWorkflowToolFromAgent,
  syncToolRegistryToolsToCore,
} from "../services/workflow/tool-catalog.js";
import type { WorkflowDefinition, WorkflowRun, WorkflowStepRun } from "../services/workflow/types.js";
import { badRequest, conflict, HttpError, notFound, unauthorized, unprocessable } from "../errors.js";
import { accessService } from "../services/access.js";
import { logger } from "../middleware/logger.js";
import { assertBoard, assertCompanyAccess, assertCompanyAdminAccess, getActorInfo } from "./authz.js";
import { assertCompanyWriteAccess } from "./authz-write.js";
import { workflowResumeRoutes } from "./workflow-resume.js";
import { assertWorkflowQaConfigWrite, updateAuthorizedWorkflowDefinition } from './workflow-qa-config-auth.js';
import { QA_REWORK_CAP_BOOST_KEY } from "../services/workflow/control-flow/types.js";

function serializeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serializeValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, serializeValue(entry)]),
    );
  }
  return value;
}

const serializeDefinition = (definition: WorkflowDefinition) => serializeValue(definition) as Record<string, unknown>;
const serializeRun = (run: WorkflowRun) => serializeValue(run) as Record<string, unknown>;
const serializeStepRun = (stepRun: WorkflowStepRun) => serializeValue(stepRun) as Record<string, unknown>;

/** [산출물 소비 하드닝 1단계] 이번 쓰기에 저장된 steps의 규칙 없는 타-단계 참조 경고(warn-only).
 * 감사는 activity log details.definitionWarnings 요약 + logger.warn 전체 문구. */
function logDefinitionStepWarnings(scope: { workflowId: string; companyId: string }, warnings: readonly WorkflowDefinitionStepWarning[]): void {
  if (!warnings.length) return;
  logger.warn({
    workflowId: scope.workflowId, companyId: scope.companyId,
    definitionWarnings: warnings.map(({ kind, stepId, referencedStepId, message }) => ({ kind, stepId, referencedStepId, message })),
  }, "workflow definition saved with selector-less work product references");
}

/** [config hygiene] 저장 시점의 비차단 advisory 경고 — warn 로그 + JSON header.
 * body 계약은 건드리지 않아 기존 응답 assertion/UI가 그대로 동작한다. */
function emitConfigHygieneWarnings(res: Response, scope: Record<string, unknown>, warnings: readonly ConfigHygieneWarning[]): void {
  if (!warnings.length) return;
  logger.warn({ ...scope, configHygieneWarnings: warnings }, "config hygiene advisory warnings");
  res.setHeader(CONFIG_HYGIENE_WARNINGS_HEADER, JSON.stringify(warnings));
}

type AgentNameById = ReadonlyMap<string, string>;

function resolveWorkflowStepAgentName(
  step: WorkflowDefinition["steps"][number],
  record: { agentName?: unknown },
  agentNameById: AgentNameById,
): string {
  const explicitAgentName = typeof record.agentName === "string" ? record.agentName.trim() : "";
  if (explicitAgentName) return explicitAgentName;

  const agentId = typeof step.agentId === "string" ? step.agentId.trim() : "";
  if (!agentId) return "";

  return agentNameById.get(agentId) ?? agentId;
}

async function listAgentNameById(db: Db, companyId: string): Promise<Map<string, string>> {
  const agentRows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(eq(agents.companyId, companyId));

  return new Map(
    agentRows
      .filter((agent) => typeof agent.id === "string" && typeof agent.name === "string" && agent.name.trim())
      .map((agent) => [agent.id, agent.name.trim()]),
  );
}

function workflowStepForUi(
  step: WorkflowDefinition["steps"][number],
  agentNameById: AgentNameById = new Map(),
): Record<string, unknown> {
  const record = step as WorkflowDefinition["steps"][number] & {
    title?: unknown;
    type?: unknown;
    toolName?: unknown;
    agentName?: unknown;
    dependsOn?: unknown;
  };
  const toolNames = Array.isArray(step.toolNames) ? step.toolNames.filter(Boolean) : [];
  const dependencies = Array.isArray(step.dependencies) ? step.dependencies : [];
  return {
    ...serializeValue(step) as Record<string, unknown>,
    id: step.id,
    title: typeof record.title === "string" ? record.title : step.name,
    description: step.description ?? "",
    type: typeof record.type === "string" ? record.type : (!step.agentId && toolNames.length > 0 ? "tool" : "agent"),
    toolName: typeof record.toolName === "string" ? record.toolName : toolNames[0] ?? "",
    agentName: resolveWorkflowStepAgentName(step, record, agentNameById),
    dependsOn: Array.isArray(record.dependsOn) ? record.dependsOn : dependencies,
    toolNames,
  };
}

function workflowDefinitionForUi(
  definition: WorkflowDefinition,
  agentNameById: AgentNameById = new Map(),
): Record<string, unknown> {
  return {
    id: definition.id,
    companyId: definition.companyId,
    name: definition.name,
    description: definition.description ?? "",
    status: definition.status ?? "active",
    source: definition.source ?? "native",
    sourceKind: definition.sourceKind ?? "workflow",
    triggerLabels: definition.triggerLabels ?? [],
    labelIds: definition.labelIds ?? [],
    schedule: definition.schedule ?? undefined,
    maxDailyRuns: definition.maxDailyRuns ?? undefined,
    timezone: definition.timezone ?? undefined,
    deadlineTime: definition.deadlineTime ?? undefined,
    lastScheduledRunAt: definition.lastScheduledRunAt?.toISOString(),
    lastScheduleError: definition.lastScheduleError ?? undefined,
    lastScheduleErrorAt: definition.lastScheduleErrorAt?.toISOString(),
    projectId: definition.projectId ?? undefined,
    createParentIssuePolicy: definition.createParentIssuePolicy ?? undefined,
    executionMode: definition.executionMode ?? undefined,
    dynamicPlanBootstrapOnly: definition.dynamicPlanBootstrapOnly ?? false,
    runInputs: definition.runInputs ?? [],
    legacyMetadata: definition.legacyMetadata ?? {},
    createdAt: definition.createdAt.toISOString(),
    updatedAt: definition.updatedAt.toISOString(),
    steps: definition.steps.map((step) => workflowStepForUi(step, agentNameById)),
  };
}

const INACTIVE_WORKFLOW_RUN_STATUSES = ["completed", "succeeded", "done", "failed", "error", "cancelled", "canceled", "aborted"];

function isActiveWorkflowRunStatus(status: string): boolean {
  return !INACTIVE_WORKFLOW_RUN_STATUSES.includes(status.trim().toLowerCase());
}

function workflowRunSummaryForUi(
  run: WorkflowRun,
  definitionNameById: Map<string, string>,
  parentIssueIdentifierById: Map<string, string>,
  parentIssueMissionIdById: Map<string, string>,
): Record<string, unknown> {
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowName: definitionNameById.get(run.workflowId) ?? run.workflowId,
    status: run.status,
    missionId: run.missionId ?? (run.parentIssueId ? parentIssueMissionIdById.get(run.parentIssueId) : undefined),
    startedAt: (run.startedAt ?? run.createdAt).toISOString(),
    completedAt: run.completedAt?.toISOString(),
    triggerSource: run.triggerSource ?? run.triggeredBy,
    parentIssueId: run.parentIssueId ?? undefined,
    parentIssueIdentifier: run.parentIssueId ? parentIssueIdentifierById.get(run.parentIssueId) : undefined,
    runLabel: run.runLabel ?? undefined,
  };
}

function canAccessRecord(req: Request, companyId: string): boolean {
  if (req.actor.type === "none") {
    throw unauthorized();
  }
  if (req.actor.type === "agent") {
    return req.actor.companyId === companyId;
  }
  if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) {
    return true;
  }
  return (req.actor.companyIds ?? []).includes(companyId);
}

function translateWorkflowDomainError(error: unknown): never {
  // [typed run-input error] 엔진 정규화 실패는 구조화 details를 그대로 400으로 번역한다.
  // 기존 문자열 기반 매핑(정의 없음 → 404, DAG/runInputs → 422 등)은 그대로 유지된다.
  if (error instanceof WorkflowRunInputValidationError) {
    throw badRequest(error.message, error.details);
  }
  if (!(error instanceof Error)) {
    throw error;
  }

  if (error.message.startsWith("Invalid workflow DAG:")) {
    throw unprocessable(error.message);
  }
  if (error.message.startsWith("Invalid workflow runInputs:")) {
    throw unprocessable(error.message);
  }
  if (error.message.startsWith("Workflow definition not found:") || error.message.startsWith("Workflow run not found:")) {
    throw notFound(error.message);
  }
  if (error.message.startsWith("Workflow does not belong to company:")) {
    throw notFound("Workflow definition not found");
  }
  if (error.message.startsWith("Cannot create workflow mission:")) {
    throw conflict(error.message);
  }
  if (error.message.startsWith("Workflow tools are unavailable:")) {
    throw conflict(error.message);
  }
  if (error.message.startsWith("Workflow already has scheduled workflow run for")) {
    throw conflict(error.message);
  }

  throw error;
}

async function workflowDomainCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    translateWorkflowDomainError(error);
  }
}

const actorForActivity = getActorInfo;

export function workflowRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);
  router.use(workflowResumeRoutes(db));
  router.get("/companies/:companyId/workflows/overview", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);

    const runCompany = eq(workflowRuns.companyId, companyId);
    const canUseBoundedRunQueries = typeof (db as { execute?: unknown }).execute === "function";
    const runsPromise = canUseBoundedRunQueries
      ? Promise.all([
        db.select().from(workflowRuns).where(and(runCompany, notInArray(workflowRuns.status, INACTIVE_WORKFLOW_RUN_STATUSES))).orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(200),
        db.select().from(workflowRuns).where(and(runCompany, inArray(workflowRuns.status, INACTIVE_WORKFLOW_RUN_STATUSES))).orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(25),
      ]).then(([activeRunRows, recentRunRows]) => [...activeRunRows, ...recentRunRows])
      : workflowService.listRuns(db, { companyId });
    const [definitions, runs, projectRows, labelRows, agentNameById] = await Promise.all([
      workflowService.listDefinitions(db, companyId),
      runsPromise,
      db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.companyId, companyId)),
      db.select({ id: labels.id, name: labels.name, color: labels.color }).from(labels).where(eq(labels.companyId, companyId)),
      listAgentNameById(db, companyId),
    ]);

    const parentIssueIds = Array.from(new Set(runs.map((run) => run.parentIssueId).filter((id): id is string => Boolean(id))));
    const parentIssueRows = parentIssueIds.length > 0
      ? await db
        .select({ id: issues.id, identifier: issues.identifier, missionId: issues.missionId })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, parentIssueIds)))
      : [];
    const parentIssueIdentifierById = new Map(parentIssueRows
      .filter((issue) => typeof issue.identifier === "string" && issue.identifier.trim())
      .map((issue) => [issue.id, issue.identifier as string]));
    const parentIssueMissionIdById = new Map(parentIssueRows
      .filter((issue) => typeof issue.missionId === "string" && issue.missionId.trim())
      .map((issue) => [issue.id, issue.missionId as string]));
    const definitionNameById = new Map(definitions.map((definition) => [definition.id, definition.name]));
    const runSummaries = runs.map((run) => workflowRunSummaryForUi(run, definitionNameById, parentIssueIdentifierById, parentIssueMissionIdById));

    res.json({
      projects: projectRows,
      labels: labelRows,
      workflows: definitions.map((definition) => workflowDefinitionForUi(definition, agentNameById)),
      activeRuns: runSummaries.filter((run) => isActiveWorkflowRunStatus(String(run.status ?? ""))),
      recentRuns: runSummaries.filter((run) => !isActiveWorkflowRunStatus(String(run.status ?? ""))).slice(0, 25),
    });
  });

  router.get("/companies/:companyId/workflows/tools", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await listWorkflowToolCatalog(db, companyId));
  });

  router.post("/companies/:companyId/workflows/tools/grants", validate(workflowToolGrantSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    const actor = actorForActivity(req);
    const grant = await grantWorkflowToolToAgent(db, {
      companyId,
      agentId: req.body.agentId,
      toolName: req.body.toolName,
      grantedBy: actor.actorId ?? actor.agentId ?? actor.actorType,
    });
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.tool_granted",
      entityType: "agent",
      entityId: req.body.agentId,
      details: { toolName: req.body.toolName },
    });
    res.status(201).json(grant);
  });

  router.delete("/companies/:companyId/workflows/tools/grants", validate(workflowToolGrantSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    const actor = actorForActivity(req);
    const revoked = await revokeWorkflowToolFromAgent(db, {
      companyId,
      agentId: req.body.agentId,
      toolName: req.body.toolName,
    });
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.tool_revoked",
      entityType: "agent",
      entityId: req.body.agentId,
      details: { toolName: req.body.toolName, revoked },
    });
    res.json({ revoked });
  });

  router.post("/companies/:companyId/workflows/tools/sync-from-tool-registry", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    const result = await syncToolRegistryToolsToCore(db, companyId);
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.tools_synced",
      entityType: "company",
      entityId: companyId,
      details: result,
    });
    res.json(result);
  });

  router.post("/companies/:companyId/workflows/qa-cap-acceptance/enable", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyAdminAccess(access, req, companyId);
    const result = await enableQaCapAcceptanceForCompany(db, companyId);
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.qa_cap_acceptance_enabled",
      entityType: "company",
      entityId: companyId,
      details: result,
    });
    res.json(result);
  });

  router.get("/companies/:companyId/workflows", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const definitions = await workflowService.listDefinitions(db, companyId);
    res.json(definitions.map(serializeDefinition));
  });

  router.post("/companies/:companyId/workflows", validate(createWorkflowDefinitionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyWriteAccess(access, req, companyId);
    assertWorkflowQaConfigWrite(req);
    const definition = await workflowDomainCall(() => workflowService.createDefinition(db, {
      ...req.body,
      companyId,
    }));
    // POST는 항상 steps를 저장하므로 저장된 정의로 경고를 계산한다(빈 배열 포함, additive 필드).
    const warnings = await findWorkflowDefinitionStepWarningsWithNodeFallback(definition.steps);
    logDefinitionStepWarnings({ workflowId: definition.id, companyId }, warnings);
    emitConfigHygieneWarnings(res, { workflowId: definition.id, companyId }, collectWorkflowAuthoringWarnings(definition.steps));
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.created",
      entityType: "workflow",
      entityId: definition.id,
      details: { name: definition.name, ...(warnings.length ? { definitionWarnings: await summarizeDefinitionStepWarningsWithNodeFallback(warnings) } : {}) },
    });
    // [산출물 소비 하드닝] 저장된 steps 대상 셀렉터 참조 lint(warn-only). 경고가 있을 때만
    // additive 필드를 노출해 기존 엄격 응답 스냅샷 계약을 보존한다.
    const selectorLintWarnings = lintWorkflowDefinitionSelectors(definition.steps);
    res.status(201).json({
      ...serializeDefinition(definition),
      warnings,
      ...(selectorLintWarnings.length > 0 ? { selectorLintWarnings } : {}),
    });
  });

  router.get("/workflows/:workflowId", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    res.json(serializeDefinition(definition));
  });

  router.patch("/workflows/:workflowId", validate(updateWorkflowDefinitionSchema), async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const existing = await workflowService.getDefinition(db, workflowId);
    if (!existing || !canAccessRecord(req, existing.companyId)) {
      throw notFound("Workflow definition not found");
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    assertWorkflowQaConfigWrite(req, existing.steps);
    const definition = await workflowDomainCall(() => updateAuthorizedWorkflowDefinition(db, workflowId, req));
    if (!definition) throw notFound("Workflow definition not found");
    // PATCH는 이번에 steps를 쓴 경우에만 경고를 계산한다(steps 미포함 패치는 경고 없음).
    const warnings = req.body.steps !== undefined ? await findWorkflowDefinitionStepWarningsWithNodeFallback(definition.steps) : undefined;
    if (warnings) logDefinitionStepWarnings({ workflowId, companyId: existing.companyId }, warnings);
    if (req.body.steps !== undefined) {
      emitConfigHygieneWarnings(res, { workflowId, companyId: existing.companyId }, collectWorkflowAuthoringWarnings(definition.steps));
    }
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.updated",
      entityType: "workflow",
      entityId: workflowId,
      details: {
        changedFields: Object.keys(req.body),
        ...(warnings?.length ? { definitionWarnings: await summarizeDefinitionStepWarningsWithNodeFallback(warnings) } : {}),
      },
    });
    const selectorLintWarnings = warnings !== undefined ? lintWorkflowDefinitionSelectors(definition.steps) : [];
    res.json(warnings === undefined ? serializeDefinition(definition) : {
      ...serializeDefinition(definition),
      warnings,
      ...(selectorLintWarnings.length > 0 ? { selectorLintWarnings } : {}),
    });
  });

  router.delete("/workflows/:workflowId", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const existing = await workflowService.getDefinition(db, workflowId);
    if (!existing || !canAccessRecord(req, existing.companyId)) {
      throw notFound("Workflow definition not found");
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const archived = await workflowService.deleteDefinition(db, workflowId);
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.archived",
      entityType: "workflow",
      entityId: workflowId,
      details: { previousStatus: existing.status ?? null },
    });
    res.json({ id: workflowId, status: "archived", archived });
  });

  router.get("/companies/:companyId/workflow-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const workflowId = typeof req.query.workflowId === "string" ? req.query.workflowId : undefined;
    const missionId = typeof req.query.missionId === "string" ? req.query.missionId : undefined;
    // ?limit= (default 200, max 500) & ?offset= (default 0) — bounded read; response shape unchanged.
    const page = parseWorkflowRunListQuery(req.query as Record<string, unknown>);
    const runs = await workflowService.listRuns(db, { companyId, workflowId, missionId, ...page });
    res.json(runs.map(serializeRun));
  });

  router.get("/workflows/:workflowId/runs", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    const page = parseWorkflowRunListQuery(req.query as Record<string, unknown>);
    const runs = await workflowService.listRuns(db, { companyId: definition.companyId, workflowId, ...page });
    res.json(runs.map(serializeRun));
  });

  router.post("/workflows/:workflowId/runs", validate(triggerWorkflowRunSchema), async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    await assertCompanyWriteAccess(access, req, definition.companyId);
    const triggeredBy = req.body.triggeredBy ?? (req.actor.type === "agent" ? "agent" : "board");
    const result = await workflowDomainCall(() => workflowService.trigger(db, {
      ...req.body,
      workflowId,
      companyId: definition.companyId,
      triggeredBy,
    }, { actor: req.actor }));
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: definition.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_run.created",
      entityType: "workflow_run",
      entityId: result.runId,
      details: { workflowId, triggerSource: req.body.triggerSource ?? null },
    });
    res.status(201).json(serializeValue(result));
  });

  router.get("/workflow-runs/:runId", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await workflowService.getRun(db, runId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow run not found");
    }
    // [approval-waiting marker] 파생 필드 — 관찰 용도라 판정 실패 시 본체 조회를 깨뜨리지 않는다.
    const [stepRuns, approvalWait] = await Promise.all([
      workflowService.listStepRuns(db, runId),
      safeMarkerForWorkflowRun(db, run.companyId, run.id),
    ]);
    res.json({ run: { ...serializeRun(run), waitingOnOperatorApproval: approvalWait }, stepRuns: stepRuns.map(serializeStepRun) });
  });

  router.get("/workflow-runs/:runId/detail", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await workflowService.getRun(db, runId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow run not found");
    }

    const [definition, stepRuns, agentNameById] = await Promise.all([
      workflowService.getDefinition(db, run.workflowId),
      workflowService.listStepRuns(db, run.id),
      listAgentNameById(db, run.companyId),
    ]);
    const issueIds = Array.from(new Set(stepRuns.map((stepRun) => stepRun.issueId).filter((id): id is string => Boolean(id))));
    const workProductsSvc = workProductService(db);
    // [stage26 s26-w4] human_wait 결정 오버레이 — 읽기 전용 배치 1쿼리(0 N+1), step-run 행 비변경 복사본에
    //   optional humanWaitDecision 을 덧입힌다. 표시/요약 전용이며 실행 권한 판정 근거로 읽히지 않는다.
    const [issueRows, productsByIssue, approvalWait, overlaidStepRuns] = await Promise.all([
      issueIds.length > 0
        ? db
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(and(eq(issues.companyId, run.companyId), inArray(issues.id, issueIds)))
        : Promise.resolve([]),
      issueIds.length > 0
        ? Promise.all(issueIds.map(async (issueId) => [issueId, await workProductsSvc.listForIssue(issueId)] as const))
        : Promise.resolve([]),
      safeMarkerForWorkflowRun(db, run.companyId, run.id),
      attachStepRunHumanWaitDecisions(db, run.companyId, stepRuns),
    ]);
    const issueIdentifierById = new Map(
      issueRows
        .filter((issue) => typeof issue.identifier === "string" && issue.identifier.trim())
        .map((issue) => [issue.id, issue.identifier as string]),
    );
    const workProductsByIssueId = new Map<string, unknown[]>();
    for (const [issueId, products] of productsByIssue) {
      workProductsByIssueId.set(issueId, products);
    }
    const stepDefinitionById = new Map((definition?.steps ?? []).map((step) => [step.id, workflowStepForUi(step, agentNameById)]));
    const serializedStepRuns = overlaidStepRuns.map((stepRun) => {
      const stepDefinition = stepDefinitionById.get(stepRun.stepId);
      const workProducts = stepRun.issueId ? workProductsByIssueId.get(stepRun.issueId) ?? [] : [];
      return {
        ...serializeStepRun(stepRun),
        stepTitle: typeof stepDefinition?.title === "string" ? stepDefinition.title : stepRun.stepId,
        stepType: typeof stepDefinition?.type === "string" ? stepDefinition.type : undefined,
        issueId: stepRun.issueId ?? undefined,
        issueIdentifier: stepRun.issueId ? issueIdentifierById.get(stepRun.issueId) : undefined,
        workProducts: serializeValue(workProducts),
      };
    });

    res.json({
      run: { ...serializeRun(run), waitingOnOperatorApproval: approvalWait },
      stepRuns: serializedStepRuns,
      workflow: definition ? workflowDefinitionForUi(definition, agentNameById) : null,
    });
  });

  // Read-only harness telemetry; same RBAC and run/step loading as /detail. Fails closed on missing run/access.
  router.get("/workflow-runs/:runId/harness-status", async (req, res) => {
    // [auth-before-lookup] 인증 없는 호출은 DB 조회 없이 즉시 401로 실패한다(회사 접근 실패는 여전히 404 fail-closed).
    if (req.actor.type === "none") {
      throw unauthorized();
    }
    const runId = req.params.runId as string;
    const run = await workflowService.getRun(db, runId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow run not found");
    }
    const stepRuns = await workflowService.listStepRuns(db, run.id);
    res.json(buildWorkflowRunHarnessSummary(run, stepRuns));
  });

  router.post("/workflow-step-runs/:stepRunId/rerun", async (req, res) => {
    const stepRunId = req.params.stepRunId as string;
    const [stepRun] = await db
      .select()
      .from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, stepRunId))
      .limit(1);
    if (!stepRun) {
      throw notFound("Workflow step run not found");
    }

    const run = await workflowService.getRun(db, stepRun.workflowRunId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow step run not found");
    }
    await assertCompanyWriteAccess(access, req, run.companyId);

    if (isCheckpointModelEnabledForMission(run.missionId)) {
      const execution = await loadExecutionDefinition(db, run.id, { requireHistorical: false });
      const allowCompletedRerun = req.actor.type === "board"
        && (req.body as Record<string, unknown> | undefined)?.allowCompletedRerun === true;
      const checkpointRerun = await rerunCheckpointStep(db, {
        companyId: run.companyId, runId: run.id, stepRunId, stepId: stepRun.stepId, steps: execution.steps, allowCompletedRerun,
      });
      if (!checkpointRerun) throw notFound("Workflow step run not found");
      if (checkpointRerun.idempotent) {
        res.json({ ok: true, idempotent: true, status: checkpointRerun.status, runId: run.id, stepId: stepRun.stepId, stepRunId, retryCount: checkpointRerun.retryCount });
        return;
      }
      const result = await syncWorkflowRunState(db, run.id, "workflow_retry");
      const actor = actorForActivity(req);
      await logActivity(db, {
        companyId: run.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "workflow_step_run.rerun",
        entityType: "workflow_step_run",
        entityId: stepRunId,
        details: { workflowRunId: run.id, workflowId: run.workflowId, stepId: stepRun.stepId, checkpointModel: true },
      });
      res.json({
        ok: true,
        idempotent: false,
        status: "pending",
        issueId: stepRun.issueId ?? null,
        resumedRun: checkpointRerun.runResumed,
        runId: run.id,
        stepId: stepRun.stepId,
        stepRunId: checkpointRerun.stepRunId,
        retryCount: checkpointRerun.retryCount,
        result: serializeValue(result),
      });
      return;
    }

    let retryResult: Awaited<ReturnType<typeof retryIssueLessToolWorkflowStep>>;
    try {
      retryResult = await retryIssueLessToolWorkflowStep(db, {
        companyId: run.companyId,
        runId: run.id,
        stepId: stepRun.stepId,
      });
    } catch (err) {
      if (
        err instanceof Error &&
        !(err instanceof HttpError) &&
        (err.message.startsWith("workproduct_selector_") ||
          err.message.startsWith("qa_artifact_") ||
          err.message.startsWith("producer_rebind_"))
      ) {
        const diagnostic = (err as { diagnostic?: unknown }).diagnostic;
        throw conflict(err.message, {
          code: err.message,
          ...(diagnostic ? { diagnostic } : {}),
        });
      }
      throw err;
    }
    if (!retryResult) {
      throw unprocessable("Only failed issue-less tool steps can be rerun directly from the core workflow UI");
    }

    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_step_run.rerun",
      entityType: "workflow_step_run",
      entityId: stepRunId,
      details: { workflowRunId: run.id, workflowId: run.workflowId, stepId: stepRun.stepId },
    });

    res.json({
      issueId: null,
      resumedRun: run.status !== "running",
      runId: run.id,
      stepId: stepRun.stepId,
      stepRunId: retryResult.stepRunId,
      result: serializeValue(retryResult.result),
    });
  });

  // [producer provenance rebind] board-only. 런 회복으로 세대가 진행돼 변경 없는 생산자 workProduct
  //   귀속이 셀렉터에 차인 경우(fail-closed 조건 검증 후) 귀속을 현재 세대로 재귀속한다.
  //   재발사는 기존 rerun 경로를 별도 호출한다(재바인딩과 재발사의 조합은 운영자 판단).
  router.post("/workflow-step-runs/:stepRunId/rebind-producer-provenance", validate(rebindProducerProvenanceSchema), async (req, res) => {
    assertBoard(req);
    const stepRunId = req.params.stepRunId as string;
    const [consumer] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)).limit(1);
    if (!consumer) throw notFound("Workflow step run not found");
    const run = await workflowService.getRun(db, consumer.workflowRunId);
    if (!run || !canAccessRecord(req, run.companyId)) throw notFound("Workflow step run not found");
    await assertCompanyAdminAccess(access, req, run.companyId);
    const toolInvocation = consumer.metadata?.toolInvocation as { dispatchError?: unknown } | undefined;
    const dispatchError = typeof consumer.lastDispatchErrorSummary === "string" && consumer.lastDispatchErrorSummary.length > 0
      ? consumer.lastDispatchErrorSummary
      : typeof toolInvocation?.dispatchError === "string" ? toolInvocation.dispatchError : "";
    if (consumer.status !== "failed" || !PRODUCER_REBIND_ELIGIBLE_DISPATCH_ERRORS.has(dispatchError)) {
      // [확장 — board recovery fence-erase] 런 회복/리컨실러가 소비 단계를 재무장·스킵해 실패 흔적
      //   (dispatch error)이 지워진 경우에도, 종료-실패(failed) 런 + 얼려진 실행정의로 증명된 실제
      //   소비자 관계(생산자 단계의 직접/전이 하위) + 서비스 층 전체 증명 사슬이 유지되면 보드가
      //   재귀속을 승인할 수 있다. 하나라도 미증명이면 기존 422 을 그대로 낸다(fail-closed).
      const boardRecoveryEligible = run.status === "failed"
        && consumer.workflowRunId === run.id
        && consumer.status !== "completed"
        && await consumerDependsOnProducer(db, {
          workflowRunId: run.id,
          consumerStepId: consumer.stepId,
          producerStepId: req.body.producerStepId,
        });
      if (!boardRecoveryEligible) {
        throw unprocessable("Only steps fenced by a stale-producer or delegated-provenance selector error can rebind or promote producer provenance");
      }
    }
    const actor = actorForActivity(req);
    const result = await rebindOrPromoteProducerProvenance(db, {
      companyId: run.companyId,
      workflowRunId: run.id,
      producerStepId: req.body.producerStepId,
      productId: req.body.productId,
      actor: { actorType: actor.actorType, actorId: actor.actorId },
    });
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_step_run.producer_provenance_rebound",
      entityType: "workflow_step_run",
      entityId: stepRunId,
      details: { workflowRunId: run.id, workflowId: run.workflowId, stepId: consumer.stepId,
        producerStepId: req.body.producerStepId, productId: req.body.productId, result },
    });
    res.json(result);
  });

  // [operator cap boost] board-only. operator 가 특정 stepRun 의 QA rework cap 을 일시적으로
  //   늘린다(workflow 정의 불변 — metadata 에만 기록). loop-driver 의 cap 판정이 이 boost 를 더해 평가.
  router.post("/workflow-step-runs/:stepRunId/qa-rework-cap-boost", async (req, res) => {
    assertBoard(req);
    const stepRunId = req.params.stepRunId as string;
    const [stepRun] = await db
      .select()
      .from(workflowStepRuns)
      .where(eq(workflowStepRuns.id, stepRunId))
      .limit(1);
    if (!stepRun) {
      throw notFound("Workflow step run not found");
    }
    const run = await workflowService.getRun(db, stepRun.workflowRunId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow step run not found");
    }
    await assertCompanyAdminAccess(access, req, run.companyId);
    const amount = Number((req.body as Record<string, unknown>)?.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 50) {
      throw unprocessable("amount must be an integer between 1 and 50");
    }
    const reason = typeof (req.body as Record<string, unknown>)?.reason === "string"
      ? String((req.body as Record<string, unknown>).reason).trim().slice(0, 500)
      : "";
    const metadata = stepRun.metadata && typeof stepRun.metadata === "object" && !Array.isArray(stepRun.metadata)
      ? { ...(stepRun.metadata as Record<string, unknown>) }
      : {};
    metadata[QA_REWORK_CAP_BOOST_KEY] = {
      amount,
      ...(reason ? { reason } : {}),
      grantedAt: new Date().toISOString(),
    };
    await db
      .update(workflowStepRuns)
      .set({ metadata })
      .where(eq(workflowStepRuns.id, stepRunId));
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_step_run.qa_rework_cap_boost",
      entityType: "workflow_step_run",
      entityId: stepRunId,
      details: { workflowRunId: run.id, stepId: stepRun.stepId, amount, reason },
    });
    res.json({
      stepRunId,
      stepId: stepRun.stepId,
      amount,
      metadata: serializeValue(metadata),
    });
  });

  router.post("/workflow-runs/:runId/resume", validate(resumeWorkflowRunSchema), async (req, res) => {
    const runId = req.params.runId as string;
    const run = await workflowService.getRun(db, runId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow run not found");
    }
    await assertCompanyWriteAccess(access, req, run.companyId);
    const result = await workflowDomainCall(() => workflowService.resumeRun(db, { runId, companyId: run.companyId }));
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_run.resumed",
      entityType: "workflow_run",
      entityId: runId,
      details: { workflowId: run.workflowId },
    });
    res.json(serializeValue(result));
  });

  router.post("/workflow-runs/:runId/cancel", validate(cancelWorkflowRunSchema), async (req, res) => {
    const runId = req.params.runId as string;
    const run = await workflowService.getRun(db, runId);
    if (!run || !canAccessRecord(req, run.companyId)) {
      throw notFound("Workflow run not found");
    }
    await assertCompanyWriteAccess(access, req, run.companyId);
    const cancelled = await workflowService.cancelRun(db, { runId, companyId: run.companyId });
    const cancelMission = req.body.cancelMission === true;
    let missionStatus: string | undefined;
    if (cancelMission && run.missionId) {
      await cancelMissionWorkflowRuns(db, { companyId: run.companyId, missionId: run.missionId });
      const mission = await missionService(db).update(run.missionId, { status: "cancelled" });
      missionStatus = mission.status;
    }
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: run.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow_run.cancelled",
      entityType: "workflow_run",
      entityId: runId,
      details: { workflowId: run.workflowId, reason: req.body.reason ?? null, cancelMission },
    });
    res.json({
      id: runId,
      runId,
      status: cancelled ? "cancelled" : run.status,
      cancelled,
      ...(run.missionId ? { missionId: run.missionId } : {}),
      ...(missionStatus ? { missionStatus } : {}),
    });
  });

  router.post("/issues/:issueId/workflow/manual-complete", hermesOpsMutationGuard("workflow.manual-complete"), validate(manualCompleteWorkflowIssueSchema), async (req, res) => {
    const issueId = req.params.issueId as string;
    const svc = issueService(db);
    const existing = await svc.getById(issueId);
    if (!existing || !canAccessRecord(req, existing.companyId)) {
      throw notFound("Issue not found");
    }
    await assertCompanyWriteAccess(access, req, existing.companyId);
    const issue = await svc.update(issueId, { status: "done", workflowSyncSource: "workflows_route" });
    if (!issue) throw notFound("Issue not found");
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: existing.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "issue.updated",
      entityType: "issue",
      entityId: issue.id,
      details: {
        status: "done",
        identifier: issue.identifier,
        source: "workflow.manual-complete",
        _previous: { status: existing.status },
      },
    });
    const run = await workflowService.syncRunStatusForIssue(db, issue.id, "workflows_route");
    res.json({ issue: serializeValue(issue), run: serializeValue(run) });
  });

  // -----------------------------------------------------------------------
  // Webhook management (board-only). Secret material is stored versioned via
  // company secrets; it is echoed back exactly once per enable/rotate and is
  // never written to activity details.
  // -----------------------------------------------------------------------

  router.post("/workflows/:workflowId/webhook", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    await assertCompanyAdminAccess(access, req, definition.companyId);
    const actor = actorForActivity(req);

    const secretValue = generateWebhookSecret();
    const secretRef = workflowWebhookSecretRef(workflowId);
    const secrets = secretService(db);
    const existingSecret = await secrets.getByName(definition.companyId, secretRef);
    if (existingSecret) {
      await secrets.rotate(existingSecret.id, { value: secretValue }, {
        userId: actor.actorType === "user" ? actor.actorId : null,
        agentId: actor.agentId,
      });
    } else {
      await secrets.create(definition.companyId, {
        name: secretRef,
        provider: "local_encrypted",
        value: secretValue,
        description: "Workflow webhook signing secret",
      }, {
        userId: actor.actorType === "user" ? actor.actorId : null,
        agentId: actor.agentId,
      });
    }

    const last4 = webhookSecretLast4(secretValue);
    const [existingConfig] = await db
      .select()
      .from(workflowWebhookConfigs)
      .where(eq(workflowWebhookConfigs.workflowId, workflowId))
      .limit(1);
    if (existingConfig) {
      await db
        .update(workflowWebhookConfigs)
        .set({ secretRef, enabled: true, secretLast4: last4, updatedAt: new Date() })
        .where(eq(workflowWebhookConfigs.id, existingConfig.id));
    } else {
      await db.insert(workflowWebhookConfigs).values({
        companyId: definition.companyId,
        workflowId,
        secretRef,
        enabled: true,
        secretLast4: last4,
      });
    }

    const wasEnabled = existingConfig?.enabled === true;
    await logActivity(db, {
      companyId: definition.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: wasEnabled ? "workflow.webhook.rotated" : "workflow.webhook.enabled",
      entityType: "workflow",
      entityId: workflowId,
      details: { secretRef },
    });

    const body = workflowWebhookEnableResponseSchema.parse({ secret: secretValue, last4, enabled: true });
    res.status(200).json(body);
  });

  router.delete("/workflows/:workflowId/webhook", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    await assertCompanyAdminAccess(access, req, definition.companyId);
    const [config] = await db
      .select()
      .from(workflowWebhookConfigs)
      .where(eq(workflowWebhookConfigs.workflowId, workflowId))
      .limit(1);
    if (!config) {
      throw notFound("Workflow webhook is not configured");
    }
    await db
      .update(workflowWebhookConfigs)
      .set({ enabled: false, updatedAt: new Date() })
      .where(eq(workflowWebhookConfigs.id, config.id));
    // Delivery receipts are preserved for audit/replay history.
    const actor = actorForActivity(req);
    await logActivity(db, {
      companyId: definition.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "workflow.webhook.disabled",
      entityType: "workflow",
      entityId: workflowId,
      details: { secretRef: config.secretRef },
    });
    const body = workflowWebhookDisableResponseSchema.parse({ enabled: false });
    res.json(body);
  });

  router.get("/workflows/:workflowId/webhook", async (req, res) => {
    const workflowId = req.params.workflowId as string;
    const definition = await workflowService.getDefinition(db, workflowId);
    if (!definition || !canAccessRecord(req, definition.companyId)) {
      throw notFound("Workflow definition not found");
    }
    assertBoard(req);
    const [config] = await db
      .select()
      .from(workflowWebhookConfigs)
      .where(eq(workflowWebhookConfigs.workflowId, workflowId))
      .limit(1);
    if (!config) {
      res.json(workflowWebhookStatusResponseSchema.parse({
        enabled: false,
        last4: null,
        deliveriesLast24h: 0,
      }));
      return;
    }
    const dayAgo = new Date(Date.now() - 24 * 3_600_000);
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(workflowWebhookDeliveries)
      .where(
        and(
          eq(workflowWebhookDeliveries.workflowId, workflowId),
          gte(workflowWebhookDeliveries.receivedAt, dayAgo),
        ),
      );
    const body = workflowWebhookStatusResponseSchema.parse({
      enabled: config.enabled,
      last4: config.secretLast4,
      deliveriesLast24h: countRow?.count ?? 0,
    });
    res.json(body);
  });

  mountWorkflowReplacementRoutes(router, db); return router;
}
import { mountWorkflowReplacementRoutes } from "./workflow-replacement.js";
