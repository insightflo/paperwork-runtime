import { and, eq, gte, inArray } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import type { WorkflowStep } from "../workflow/dag-engine.js";
import { mechanicalQaRejectionSummary, resolveEdges } from "../workflow/control-flow/edge-condition.js";
import { readWorkflowReworkContract, type WorkflowReworkContract } from "../workflow/control-flow/rework-contract.js";
import { readCapBoostAmount } from "../workflow/control-flow/types.js";
import { isQaLikeStep } from "../workflow-step-role.js";
import type { MissionSupervisionWorkflowStepRow } from "./mission-supervision-context.js";
import { LIVE_WAKEUP_STATUSES } from "./owner-action-unblock-handback.js";
import { isIssueLessToolWorkflowStep } from "./tool-step-failure.js";

const MECHANICAL_QA_REWORK_FRESH_GRACE_MS = 120 * 60 * 1000;
const LIVE_RUN_STATUSES = ["queued", "running"] as const;

type InactiveMechanicalQaReworkReason =
  | "not_exact_qa_artifact_rejection"
  | "no_structured_back_edge"
  | "producer_step_run_missing"
  | "cap_exhausted"
  | "stale_or_inactive_rework";

export type ActiveMechanicalQaRework =
  | { active: true; producerStepId: string; producerStepRunId: string; evidence:
      "fresh_control_flow_iteration" | "generation_bound_execution" | "issue_bound_execution" }
  | { active: false; reason: InactiveMechanicalQaReworkReason };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function hasToolStepFailureExecutionEvidence(stepRun: {
  startedAt: Date | null;
  lastDispatchAttemptAt: Date | null;
  lastDispatchAcceptedAt: Date | null;
  lastDispatchErrorAt: Date | null;
  lastDispatchRequestId: string | null;
  metadata: unknown;
}): boolean {
  if (
    stepRun.startedAt
    || stepRun.lastDispatchAttemptAt
    || stepRun.lastDispatchAcceptedAt
    || stepRun.lastDispatchErrorAt
    || (typeof stepRun.lastDispatchRequestId === "string" && stepRun.lastDispatchRequestId.trim().length > 0)
  ) return true;
  const metadata = record(stepRun.metadata);
  return Object.keys(record(metadata.toolInvocation)).length > 0
    || Object.keys(record(metadata.toolResult)).length > 0
    || Object.keys(record(metadata.retentionDeleted)).length > 0;
}

export function issueLessToolRecoveryOwnsFailure(
  row: MissionSupervisionWorkflowStepRow,
): boolean {
  const workflowSteps = (row.definition.stepsJson as WorkflowStep[] | null) ?? [];
  const workflowStep = workflowSteps.find((step) => step.id === row.stepRun.stepId) ?? null;
  return toolRecoveryOwnsStepFailure(workflowStep, row.stepRun);
}

export function toolRecoveryOwnsStepFailure(step: WorkflowStep | null, stepRun: MissionSupervisionWorkflowStepRow["stepRun"]): boolean {
  if (!isIssueLessToolWorkflowStep(step, stepRun.issueId)) return false;
  if (stepRun.status !== "failed") return false;
  if (!hasToolStepFailureExecutionEvidence(stepRun)) return false;
  return true;
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function exactNonblankString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value;
}

function schemaValidReworkContract(value: unknown): WorkflowReworkContract | null {
  const raw = objectRecord(value);
  if (!raw) return null;
  if (!exactNonblankString(raw.producerStepId)) return null;
  if (!Number.isInteger(raw.currentIteration) || (raw.currentIteration as number) < 0) return null;
  if (!Number.isInteger(raw.maxIterations) || (raw.maxIterations as number) < 1) return null;
  if (!exactNonblankString(raw.iterationLabel)) return null;
  if (!exactNonblankString(raw.createdAt) || !Number.isFinite(Date.parse(raw.createdAt as string))) return null;
  if (!nullableString(raw.dependencyArtifacts) || !nullableString(raw.producerIssueInstruction)) return null;
  if (!Array.isArray(raw.qaFeedbacks) || !raw.qaFeedbacks.every((entry) => {
    const feedback = objectRecord(entry);
    return feedback !== null
      && exactNonblankString(feedback.qaStepId)
      && (feedback.qaIssueId === null || exactNonblankString(feedback.qaIssueId))
      && nullableString(feedback.feedback);
  })) return null;
  if (!Array.isArray(raw.requiredActions) || !raw.requiredActions.every((entry) => typeof entry === "string")) return null;
  if (!Array.isArray(raw.producerWorkProducts) || !raw.producerWorkProducts.every((entry) => {
    const product = objectRecord(entry);
    return product !== null && typeof product.title === "string" && typeof product.ref === "string";
  })) return null;
  return readWorkflowReworkContract(raw);
}

function validBoundedQaBackEdges(step: WorkflowStep) {
  return resolveEdges(step).filter((edge) => edge.when === "qa_request_changes"
    && edge.isBackEdge === true
    && typeof edge.maxIterations === "number"
    && Number.isInteger(edge.maxIterations)
    && edge.maxIterations >= 1);
}

async function hasGenerationBoundExecution(db: Db, input: {
  companyId: string;
  producerStepRunId: string;
  executionGeneration: number;
}): Promise<boolean> {
  const heartbeat = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.workflowStepRunId, input.producerStepRunId),
    eq(heartbeatRuns.workflowExecutionGeneration, input.executionGeneration),
    inArray(heartbeatRuns.status, [...LIVE_RUN_STATUSES]),
  )).limit(1);
  if (heartbeat.length > 0) return true;
  const wakeup = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId),
    eq(agentWakeupRequests.workflowStepRunId, input.producerStepRunId),
    eq(agentWakeupRequests.workflowExecutionGeneration, input.executionGeneration),
    inArray(agentWakeupRequests.status, [...LIVE_WAKEUP_STATUSES]),
  )).limit(1);
  return wakeup.length > 0;
}

async function hasIssueBoundExecution(db: Db, input: {
  companyId: string;
  issueId: string;
  createdAt: Date;
}): Promise<boolean> {
  const heartbeat = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, input.companyId),
    eq(heartbeatRuns.issueId, input.issueId),
    inArray(heartbeatRuns.status, [...LIVE_RUN_STATUSES]),
    gte(heartbeatRuns.createdAt, input.createdAt),
  )).limit(1);
  if (heartbeat.length > 0) return true;
  const wakeup = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, input.companyId),
    eq(agentWakeupRequests.issueId, input.issueId),
    inArray(agentWakeupRequests.status, [...LIVE_WAKEUP_STATUSES]),
    gte(agentWakeupRequests.createdAt, input.createdAt),
  )).limit(1);
  return wakeup.length > 0;
}

export async function probeActiveMechanicalQaRework(input: {
  db: Db;
  companyId: string;
  missionId: string;
  row: MissionSupervisionWorkflowStepRow;
  stepRows: MissionSupervisionWorkflowStepRow[];
  now?: Date;
}): Promise<ActiveMechanicalQaRework> {
  const now = input.now ?? new Date();
  const inactive = (reason: InactiveMechanicalQaReworkReason): ActiveMechanicalQaRework => ({ active: false, reason });
  const { row } = input;
  const steps = Array.isArray(row.definition.stepsJson) ? row.definition.stepsJson as WorkflowStep[] : [];
  const qaSteps = steps.filter((step) => step?.id === row.stepRun.stepId);
  if (
    row.run.companyId !== input.companyId
    || row.run.missionId !== input.missionId
    || row.definition.id !== row.run.workflowId
    || row.definition.companyId !== input.companyId
    || row.stepRun.workflowRunId !== row.run.id
    || row.stepRun.issueId !== null
    || row.stepRun.status !== "failed"
    || qaSteps.length !== 1
    || !isQaLikeStep(qaSteps[0]!)
    || mechanicalQaRejectionSummary(row.stepRun) !== "qa_artifact_verdict_failed"
  ) return inactive("not_exact_qa_artifact_rejection");
  const qaStep = qaSteps[0]!;
  const producers = steps.flatMap((step) => {
    if (!step?.id) return [];
    const validEdges = validBoundedQaBackEdges(step);
    return validEdges.some((edge) => edge.stepId === qaStep.id)
      ? [{ step, capBase: Math.max(...validEdges.map((edge) => edge.maxIterations!)) }]
      : [];
  });
  if (producers.length === 0) return inactive("no_structured_back_edge");

  let firstFailure: InactiveMechanicalQaReworkReason = "producer_step_run_missing";
  for (const producer of producers) {
    const producerRows = input.stepRows.filter((candidate) => candidate.run.id === row.run.id
      && candidate.stepRun.stepId === producer.step.id);
    if (producerRows.length !== 1) continue;
    const producerRow = producerRows[0]!;
    const producerRun = producerRow.stepRun;
    if (producerRow.run.companyId !== input.companyId
      || producerRow.run.missionId !== input.missionId
      || producerRun.workflowRunId !== row.run.id) continue;

    const iteration = producerRun.iterationIndex ?? 0;
    const effectiveCap = producer.capBase + readCapBoostAmount(producerRun.metadata);
    if (!Number.isInteger(iteration) || iteration < 1 || iteration > effectiveCap) {
      firstFailure = firstFailure === "producer_step_run_missing" ? "cap_exhausted" : firstFailure;
      continue;
    }

    const contract = schemaValidReworkContract(record(producerRun.metadata).workflowReworkContract);
    const contractCreatedAtMs = contract ? Date.parse(contract.createdAt) : Number.NaN;
    const exactQaFeedback = contract?.qaFeedbacks.some((feedback) => feedback.qaStepId === qaStep.id && feedback.qaIssueId === null) === true;
    if (!contract || contract.producerStepId !== producer.step.id || !exactQaFeedback
      || contract.currentIteration + 1 !== iteration || !Number.isFinite(contractCreatedAtMs)) {
      firstFailure = firstFailure === "producer_step_run_missing" ? "stale_or_inactive_rework" : firstFailure;
      continue;
    }

    if (await hasGenerationBoundExecution(input.db, {
      companyId: input.companyId,
      producerStepRunId: producerRun.id,
      executionGeneration: producerRun.executionGeneration,
    })) {
      return { active: true, producerStepId: producer.step.id, producerStepRunId: producerRun.id, evidence: "generation_bound_execution" };
    }
    if (producerRun.issueId && await hasIssueBoundExecution(input.db, {
      companyId: input.companyId,
      issueId: producerRun.issueId,
      createdAt: new Date(contractCreatedAtMs),
    })) {
      return { active: true, producerStepId: producer.step.id, producerStepRunId: producerRun.id, evidence: "issue_bound_execution" };
    }
    if ((producerRun.status === "pending" || producerRun.status === "running")
      && now.getTime() - contractCreatedAtMs < MECHANICAL_QA_REWORK_FRESH_GRACE_MS) {
      return { active: true, producerStepId: producer.step.id, producerStepRunId: producerRun.id, evidence: "fresh_control_flow_iteration" };
    }
    firstFailure = firstFailure === "producer_step_run_missing" ? "stale_or_inactive_rework" : firstFailure;
  }
  return inactive(firstFailure);
}
