import { and, eq, gte, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import { agents, agentToolGrants, issues, toolDefinitions, workflowRecoveryAuthorities, workflowRuns,
  workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db } from "@paperwork/db";
import { unprocessable } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { loadExecutionDefinition } from "../workflow/execution-definition.js";
import { workflowRunInputContractMetadataProvenance } from "../workflow/workflow-run-create.js";
import { latestWorkflowRunOrder } from "../workflow/workflow-run-order.js";
import { hasPendingWorkflowRetryAuthority } from "../workflow/workflow-retry-in-flight.js";
import { decideToolStepRetryEligibility, getWorkflowStepToolNames } from "./tool-step-failure.js";
import {
  assessEscalationSubmissionQuality,
  isGenericEmptyEscalationText,
  type EscalationStructuredOptionLike,
} from "./escalation-submission-quality.js";

type SelectDb = Pick<Db, "select">;
const uuid = z.string().uuid();
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const resolutionAttemptSchema = z.object({
  action: z.enum(["retry", "rework", "replan", "auto_recovery", "tool_remediation", "huddle", "diagnosis", "other"]),
  outcome: z.enum(["failed", "exhausted", "unavailable"]), cause: z.string().trim().min(1).max(300),
}).strict();
const admissionCauseSchema = z.enum(["retry_exhausted", "missing_tool_grant", "missing_external_input", "mission_recovery_record"]);
const targetSchema = z.object({ workflowRunId: uuid, stepRunId: uuid.optional(), stepId: z.string().trim().min(1).max(200).optional(),
  executionGeneration: z.number().int().nonnegative().optional() }).strict();
const evidenceRefSchema = z.object({ kind: z.enum(["tool_recovery_card", "failed_run", "terminal_decision"]), id: uuid }).strict();
const humanRequiredCauseSchema = z.object({
  kind: z.enum(["missing_tool_grant", "missing_external_input"]), toolName: z.string().trim().min(1).max(200).optional(),
  agentName: z.string().trim().min(1).max(200).optional(), inputName: z.string().trim().min(1).max(200).optional(),
  details: z.string().trim().min(1).max(300).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.kind === "missing_tool_grant" && (!value.toolName || !value.agentName)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toolName"], message: "missing_tool_grant requires toolName and agentName" });
  if (value.kind === "missing_external_input" && !value.inputName) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["inputName"], message: "missing_external_input requires inputName" });
});
const toolRecoveryPayloadSchema = z.union([
  z.object({ schemaVersion: z.literal(1), kind: z.literal("tool_step"), workflowRunId: uuid, stepRunId: uuid }).strict(),
  z.object({ schemaVersion: z.literal(2), kind: z.literal("tool_step"), companyId: uuid, missionId: uuid, anchorIssueId: uuid,
    sourceIssueId: uuid, workflowRunId: uuid, stepRunId: uuid }).strict(),
]);

/** Versioned machine-checkable evidence; prose remains display text, never admission authority. */
export const ownerHumanResolutionEvidenceSchema = z.object({
  schemaVersion: z.literal(1), exhausted: z.literal(true), cause: admissionCauseSchema,
  attemptCount: z.number().int().min(0).max(20), lastFailureCause: z.string().trim().min(1).max(500),
  attempts: z.array(resolutionAttemptSchema).min(1).max(5).optional(), target: targetSchema.optional(),
  evidenceRef: evidenceRefSchema.optional(), humanRequiredCause: humanRequiredCauseSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
  if (value.attemptCount > 0 && !value.attempts) issue("attempts", "attempts are required when attemptCount is positive");
  if (value.attempts && value.attemptCount !== value.attempts.length) issue("attemptCount", "attemptCount must equal the number of structured attempts");
  if (value.cause === "retry_exhausted" && (!value.target?.stepRunId || value.target.executionGeneration === undefined)) issue("target", "retry_exhausted requires target workflowRunId, stepRunId and executionGeneration");
  if (value.cause === "missing_tool_grant" && (!value.target || (!value.target.stepRunId && !value.target.stepId))) issue("target", "missing_tool_grant must name the affected step");
  if ((value.cause === "missing_external_input" || value.cause === "mission_recovery_record") && !value.evidenceRef) issue("evidenceRef", "this cause requires a loadable independent evidence reference");
  if (value.cause === "missing_tool_grant" && value.humanRequiredCause?.kind !== "missing_tool_grant") issue("humanRequiredCause", "missing_tool_grant cause details are required");
  if (value.cause === "missing_external_input" && value.humanRequiredCause?.kind !== "missing_external_input") issue("humanRequiredCause", "missing_external_input cause details are required");
});
export type OwnerHumanResolutionEvidence = z.infer<typeof ownerHumanResolutionEvidenceSchema>;
export type OwnerHumanResolutionEvidenceCheck = { ok: true; evidence: OwnerHumanResolutionEvidence }
  | { ok: false; reason: "missing" | "invalid_json" | "invalid_shape"; detail?: string };

export function evaluateOwnerHumanResolutionEvidence(value: unknown): OwnerHumanResolutionEvidenceCheck {
  if (value == null || (typeof value === "string" && value.trim().length === 0)) return { ok: false, reason: "missing" };
  let candidate = value;
  if (typeof value === "string") {
    try { candidate = JSON.parse(value); } catch { return { ok: false, reason: "invalid_json" }; }
  }
  const parsed = ownerHumanResolutionEvidenceSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, reason: "invalid_shape", detail: issue ? `${issue.path.join(".") || "evidence"}: ${issue.message}` : "schema mismatch" };
  }
  return { ok: true, evidence: parsed.data };
}

export type OwnerHumanAdmissionCauseCode = "R_REWORK_CAPABLE_RUN" | "G_MISSING_TOOL_GRANT" | "X_MISSING_EXTERNAL_INPUT"
  | "T_RETRY_EXHAUSTED" | "O_MISSION_RECOVERY_RECORD" | "EVIDENCE_REQUIRED" | "EVIDENCE_MISMATCH" | "IN_FLIGHT_RECOVERY";
export type OwnerHumanAdmissionResult = { accepted: false; causeCode: OwnerHumanAdmissionCauseCode; guidance: string }
  | { accepted: true; causeCode: Exclude<OwnerHumanAdmissionCauseCode, "R_REWORK_CAPABLE_RUN" | "EVIDENCE_REQUIRED" | "EVIDENCE_MISMATCH" | "IN_FLIGHT_RECOVERY">; guidance: string };
type AuthorityInput = { targetKind: "oversight" | "source_issue" | "tool_step"; sourceIssueId?: string | null;
  workflowRunId?: string | null; stepRunId?: string | null; agentId: string };
type Resolution = { run: typeof workflowRuns.$inferSelect | null; steps: Array<typeof workflowStepRuns.$inferSelect>;
  definitionSteps: unknown[]; definitionRunInputs: unknown[]; hasInputContract: boolean; inputContractProvenance: string; definitionError: string | null };
const rejected = (causeCode: OwnerHumanAdmissionCauseCode, guidance: string): OwnerHumanAdmissionResult => ({ accepted: false, causeCode, guidance });
const accepted = (causeCode: Extract<OwnerHumanAdmissionCauseCode, "G_MISSING_TOOL_GRANT" | "X_MISSING_EXTERNAL_INPUT" | "T_RETRY_EXHAUSTED" | "O_MISSION_RECOVERY_RECORD">, guidance: string): OwnerHumanAdmissionResult => ({ accepted: true, causeCode, guidance });

async function resolveAdmissionTarget(db: SelectDb, companyId: string, missionId: string): Promise<Resolution> {
  const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId)))
    .orderBy(...latestWorkflowRunOrder()).limit(1);
  if (!run) return { run: null, steps: [], definitionSteps: [], definitionRunInputs: [], hasInputContract: false, inputContractProvenance: "absent", definitionError: null };
  const steps = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id));
  const metadata = isRecord(run.metadata) ? run.metadata : {};
  const contractInfo = workflowRunInputContractMetadataProvenance(metadata);
  const contract = contractInfo.value;
  const contractProven = contractInfo.provenance === "server_owned" || contractInfo.provenance === "legacy_injected";
  try {
    const definition = await loadExecutionDefinition(db, run.id, { requireHistorical: true });
    return { run, steps, definitionSteps: definition.steps, definitionRunInputs: Array.isArray(contract) ? contract : [],
      hasInputContract: contractProven && Array.isArray(contract), inputContractProvenance: contractInfo.provenance, definitionError: null };
  } catch (error) {
    return { run, steps, definitionSteps: [], definitionRunInputs: Array.isArray(contract) ? contract : [],
      hasInputContract: contractProven && Array.isArray(contract), inputContractProvenance: contractInfo.provenance,
      definitionError: error instanceof Error ? error.message : String(error) };
  }
}
function evidenceStep(resolution: Resolution, target: z.infer<typeof targetSchema>) {
  const matches = resolution.steps.filter((step) => target.stepRunId ? step.id === target.stepRunId : step.stepId === target.stepId);
  return matches.length === 1 && resolution.run?.id === target.workflowRunId ? matches[0]! : null;
}
function definitionStep(resolution: Resolution, stepId: string): Record<string, unknown> | null {
  const matches = resolution.definitionSteps.filter((step): step is Record<string, unknown> => isRecord(step) && step.id === stepId);
  return matches.length === 1 ? matches[0]! : null;
}
function explicitTargetError(resolution: Resolution, target?: z.infer<typeof targetSchema>): string | null {
  if (!target) return null;
  if (!resolution.run || target.workflowRunId !== resolution.run.id) return "explicit target names a run other than the mission's current latest run";
  if (!target.stepRunId && !target.stepId) return null;
  const step = evidenceStep(resolution, target);
  if (!step) return "explicit target names a step outside the mission's current latest run or contradicts stepRunId/stepId";
  if (target.executionGeneration !== undefined && target.executionGeneration !== step.executionGeneration) return "explicit target generation contradicts durable step state";
  return null;
}
const missingValue = (value: unknown) => value == null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);

async function validateMissingGrant(db: SelectDb, input: { companyId: string; authorityAgentId: string; evidence: OwnerHumanResolutionEvidence; resolution: Resolution }): Promise<string | null> {
  const cause = input.evidence.humanRequiredCause, target = input.evidence.target;
  if (!cause || cause.kind !== "missing_tool_grant" || !target) return "missing grant evidence must name the tool, agent and step";
  const stepRun = evidenceStep(input.resolution, target);
  if (!stepRun) return "the cited step is not part of the mission's current latest run or is ambiguous/stale";
  const step = definitionStep(input.resolution, stepRun.stepId);
  if (!step || !getWorkflowStepToolNames(step).includes(cause.toolName!)) return `tool "${cause.toolName}" is not declared in the cited frozen workflow step toolNames`;
  const matchedAgents = await db.select().from(agents).where(and(eq(agents.companyId, input.companyId), eq(agents.name, cause.agentName!))).limit(2);
  const agent = matchedAgents.length === 1 ? matchedAgents[0]! : null;
  if (!agent) return `agent "${cause.agentName}" is not a unique current company agent`;
  const declaredAgent = [step.agentName, step.agentId, step.assigneeAgentId].find((value) => typeof value === "string" && value.trim());
  if (typeof declaredAgent === "string" && declaredAgent !== agent.name && declaredAgent !== agent.id) return "the named agent is not the cited step's declared agent";
  if (typeof declaredAgent !== "string" && agent.id !== input.authorityAgentId) return "the named agent is not the authority-holding executor for the cited step";
  const grants = await db.select({ id: agentToolGrants.id }).from(agentToolGrants)
    .innerJoin(toolDefinitions, eq(agentToolGrants.toolId, toolDefinitions.id)).where(and(
      eq(agentToolGrants.companyId, input.companyId), eq(agentToolGrants.agentId, agent.id), eq(toolDefinitions.name, cause.toolName!),
    )).limit(1);
  return grants.length ? `tool "${cause.toolName}" is currently granted to agent "${cause.agentName}"` : null;
}
async function validateMissingExternalInput(input: { evidence: OwnerHumanResolutionEvidence; resolution: Resolution }): Promise<string | null> {
  const cause = input.evidence.humanRequiredCause, ref = input.evidence.evidenceRef, run = input.resolution.run;
  if (!cause || cause.kind !== "missing_external_input" || !ref || !run) return "missing external input requires a failed_run evidence reference on the current latest run";
  if (ref.kind !== "failed_run" || ref.id !== run.id) return "the external-input evidence reference must name the mission's current latest run";
  if (run.status !== "failed") return "the referenced failed_run did not fail; cite the actual failed current run";
  if (!input.resolution.hasInputContract) return "the run has no server-proven frozen input contract; do not use the live workflow definition or user metadata — create a replacement run with a captured contract";
  const declarations = input.resolution.definitionRunInputs.filter((item): item is Record<string, unknown> => isRecord(item) && item.key === cause.inputName);
  if (declarations.length !== 1) return `the frozen launch contract has no workflow runInputs declaration for "${cause.inputName}"; declare it as required before asking a human`;
  if (declarations[0]!.required === false) return `frozen workflow run input "${cause.inputName}" is not declared required`;
  return missingValue(isRecord(run.metadata) ? run.metadata[cause.inputName!] : undefined) ? null : `workflow run input "${cause.inputName}" is currently present`;
}
async function validateRetryExhausted(input: { evidence: OwnerHumanResolutionEvidence; resolution: Resolution }): Promise<string | null> {
  const target = input.evidence.target;
  if (!target) return "retry exhaustion evidence must name the exact current run, step and generation";
  const stepRun = evidenceStep(input.resolution, target);
  if (!stepRun) return "the cited retry target is stale, sibling-run evidence, or absent from the mission's current latest run";
  if (target.executionGeneration !== stepRun.executionGeneration) return "the cited retry generation contradicts durable step state";
  if (stepRun.status !== "failed") return "the cited step is not durably failed";
  const recordedAttempts = Array.isArray(isRecord(stepRun.metadata) ? stepRun.metadata.workflowRetryAttempts : null) ? (stepRun.metadata as Record<string, unknown>).workflowRetryAttempts as unknown[] : null;
  if (input.evidence.attemptCount !== stepRun.retryCount && input.evidence.attemptCount !== recordedAttempts?.length) return "submitted attemptCount contradicts durable retry facts";
  const step = definitionStep(input.resolution, stepRun.stepId);
  if (!step) return "the frozen execution definition does not contain exactly one cited step; do not use the live workflow definition";
  const decision = decideToolStepRetryEligibility(step, stepRun);
  if (!decision.retryExhausted) {
    if (decision.retryCeiling === 0) {
      return `the ${decision.classification.className} failure class has not reached its retry ceiling of 0; automatic retry is disabled for this failure class — submit a mission_recovery_record (terminal_decision or open tool-recovery card) or replan instead of retry_exhausted`;
    }
    return `the ${decision.classification.className} failure class has not reached its retry ceiling of ${decision.retryCeiling}; use the configured deterministic retry path before asking a human`;
  }
  return null;
}
async function validateMissionRecord(db: SelectDb, input: { companyId: string; missionId: string; evidence: OwnerHumanResolutionEvidence; resolution: Resolution }): Promise<string | null> {
  const ref = input.evidence.evidenceRef, run = input.resolution.run;
  if (!ref || !run) return "mission-only human asks require a loadable unresolved diagnosis or recovery record for the current mission run";
  if (run.status !== "failed" && !input.resolution.steps.some((step) => step.status === "failed")) return "the current mission run has no unresolved failure for the cited recovery record";
  if (ref.kind === "failed_run") return "a failed run id is not an independent diagnosis or recovery record; cite a terminal decision or open tool-recovery card";
  if (ref.kind === "terminal_decision") {
    const [row] = await db.select().from(workflowTerminalDecisions).where(and(eq(workflowTerminalDecisions.id, ref.id), eq(workflowTerminalDecisions.companyId, input.companyId))).limit(1);
    if (!row || row.workflowRunId !== run.id) return "the terminal diagnosis reference is not loadable for the mission's current latest run";
    if (row.decision !== "failed" || !row.policyCause.trim() || !row.discoveryPath.trim() || !row.origin.trim() || !isRecord(row.recoveryGate) || !isRecord(row.capturedStopTargets)) return "the terminal diagnosis record is corrupt or is not a valid unresolved failure diagnosis";
    const [consumed] = await db.select({ id: workflowRecoveryAuthorities.id }).from(workflowRecoveryAuthorities).where(eq(workflowRecoveryAuthorities.targetDecisionId, row.id)).limit(1);
    return consumed ? "the terminal diagnosis has already been consumed or superseded; diagnose the current unresolved failure again" : null;
  }
  const [link] = await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, input.companyId),
    eq(workflowTransitionEvents.missionId, input.missionId), eq(workflowTransitionEvents.issueId, ref.id), eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"))).limit(1);
  if (!link) return "the tool-recovery card reference is not loadable for the mission's current latest run";
  const payload = toolRecoveryPayloadSchema.safeParse(link.payload);
  if (!payload.success || payload.data.workflowRunId !== run.id || payload.data.workflowRunId !== link.workflowRunId || payload.data.stepRunId !== link.workflowStepRunId) return "the tool-recovery card linkage is corrupt or contradicts the current run";
  const [issue] = await db.select().from(issues).where(and(eq(issues.id, ref.id), eq(issues.companyId, input.companyId), eq(issues.missionId, input.missionId))).limit(1);
  if (!issue || issue.hiddenAt || ["done", "cancelled"].includes(issue.status)) return "the cited recovery issue is closed, superseded, or outside the current mission";
  return input.resolution.steps.some((step) => step.id === payload.data.stepRunId && step.workflowRunId === run.id && step.status === "failed")
    ? null : "the cited recovery issue is not bound to the current unresolved failed step";
}

/** Evaluates every agent-initiated human ask against durable mission/run/step authority. */
export async function evaluateOwnerHumanCardAdmission(db: SelectDb, input: {
  companyId: string; missionId: string; decision: string; evidence?: string | null; authority: AuthorityInput;
}): Promise<OwnerHumanAdmissionResult> {
  const resolution = await resolveAdmissionTarget(db, input.companyId, input.missionId);
  const activeStep = resolution.run && ["running", "queued"].includes(resolution.run.status) ? resolution.steps.find((step) => step.status === "running") : undefined;
  const pendingRetryStep = resolution.steps.find((step) => hasPendingWorkflowRetryAuthority(step));
  const inFlight = () => rejected("IN_FLIGHT_RECOVERY", "recovery is already in flight for the mission's current latest run; wait for the active retry/rework step instead of opening another human card");
  if (activeStep || pendingRetryStep) return inFlight();
  if (resolution.definitionError) {
    logger.warn({ code: "owner_human_card_definition_integrity_rejected", workflowRunId: resolution.run?.id }, "owner human card rejected: frozen execution definition is not verifiable");
    return rejected("EVIDENCE_REQUIRED", `the run's frozen workflow definition cannot be verified (${resolution.definitionError}); do not use the live workflow definition — repair or replace the run contract before asking a human`);
  }
  const parsed = evaluateOwnerHumanResolutionEvidence(input.evidence);
  if (!parsed.ok) {
    return rejected("EVIDENCE_REQUIRED", parsed.reason === "invalid_shape"
      ? `structured schemaVersion 1 evidence is invalid (${parsed.detail ?? "schema mismatch"}); use a loadable independent recovery/diagnosis reference, not self-authored prose`
      : "structured schemaVersion 1 evidence is required; missing or corrupt diagnosis JSON cannot justify a human card — cite a valid unresolved independent diagnosis or recovery record");
  }
  const evidence = parsed.evidence;
  const targetError = explicitTargetError(resolution, evidence.target);
  if (targetError) return rejected("EVIDENCE_MISMATCH", `explicit evidence target contradicts the current run/step authority: ${targetError}`);
  const authorityMismatch = input.authority.targetKind === "tool_step" && ["retry_exhausted", "missing_tool_grant"].includes(evidence.cause)
    && (!evidence.target || evidence.target.workflowRunId !== input.authority.workflowRunId || evidence.target.stepRunId !== input.authority.stepRunId)
    ? "submitted evidence does not match the authority-locked tool-step target" : null;
  if (authorityMismatch) return rejected("EVIDENCE_MISMATCH", authorityMismatch);
  const mismatch = evidence.cause === "missing_tool_grant" ? await validateMissingGrant(db, { companyId: input.companyId, authorityAgentId: input.authority.agentId, evidence, resolution })
    : evidence.cause === "missing_external_input" ? await validateMissingExternalInput({ evidence, resolution })
    : evidence.cause === "retry_exhausted" ? await validateRetryExhausted({ evidence, resolution })
    : await validateMissionRecord(db, { companyId: input.companyId, missionId: input.missionId, evidence, resolution });
  if (!mismatch) {
    if (evidence.cause === "missing_tool_grant") return accepted("G_MISSING_TOOL_GRANT", "validated current missing tool grant; no automatic retry or grant is permitted");
    if (evidence.cause === "missing_external_input") return accepted("X_MISSING_EXTERNAL_INPUT", "validated declared required run input is absent in the frozen launch contract");
    if (evidence.cause === "retry_exhausted") return accepted("T_RETRY_EXHAUSTED", "durable retry facts corroborate that the failure class reached its own bounded retry ceiling");
    return accepted("O_MISSION_RECOVERY_RECORD", "loadable unresolved independent diagnosis/recovery record corroborates the mission-only ask");
  }
  if (evidence.cause === "mission_recovery_record") return rejected("EVIDENCE_REQUIRED", `the independent diagnosis/recovery evidence was rejected: ${mismatch}`);
  if (resolution.run?.status === "failed" || resolution.steps.some((step) => step.status === "failed")) {
    return rejected("R_REWORK_CAPABLE_RUN", `rework/retry first: the mission's current latest run is failed or has a rework-capable failed step; the submitted ${evidence.cause} evidence was not validated (${mismatch})`);
  }
  return rejected("EVIDENCE_MISMATCH", `${evidence.cause} evidence was rejected: ${mismatch}`);
}

export async function assertOwnerHumanSubmissionAdmission(db: SelectDb, input: {
  companyId: string; missionId: string; decision: string; evidence?: string | null; authority: AuthorityInput;
}): Promise<void> {
  const admission = await evaluateOwnerHumanCardAdmission(db, input);
  if (admission.accepted) return;
  logger.warn({ code: "owner_human_card_admission_rejected", causeCode: admission.causeCode }, "owner human card admission rejected");
  throw unprocessable(admission.guidance, {
    code: admission.causeCode === "EVIDENCE_REQUIRED" ? "owner_human_resolution_evidence_required"
      : admission.causeCode === "IN_FLIGHT_RECOVERY" ? "mission_rework_in_progress" : "owner_human_card_admission_rejected",
    admissionCauseCode: admission.causeCode, missionId: input.missionId, decision: input.decision, guidance: admission.guidance,
  });
}
export function hasConcreteHumanCardContent(input: {
  reason?: string | null;
  nextAction?: string | null;
  structuredOptions?: ReadonlyArray<EscalationStructuredOptionLike> | null;
}): boolean {
  if (assessEscalationSubmissionQuality(input).hasConcreteStructuredOptions) return true;
  return !isGenericEmptyEscalationText(input.reason) || !isGenericEmptyEscalationText(input.nextAction);
}
export async function findActiveMissionReworkStep(db: SelectDb, companyId: string, missionId: string): Promise<{ workflowRunId: string; stepRunId: string; stepId: string; reworkState?: "failed_rework_capable" } | null> {
  const baseSelect = () => db.select({ workflowRunId: workflowStepRuns.workflowRunId, stepRunId: workflowStepRuns.id, stepId: workflowStepRuns.stepId })
    .from(workflowStepRuns).innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id));
  const rows = await baseSelect().where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId),
    inArray(workflowRuns.status, ["running", "queued"]), eq(workflowStepRuns.status, "running"))).limit(1);
  if (rows[0]) return rows[0];
  const failedRows = await baseSelect().where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId),
    eq(workflowRuns.status, "failed"), eq(workflowStepRuns.status, "failed"))).limit(1);
  const failed = failedRows[0];
  return failed ? { ...failed, reworkState: "failed_rework_capable" as const } : null;
}
export async function findNewerActiveWorkflowRun(db: SelectDb, companyId: string, missionId: string, workflowRunId: string): Promise<{ newerWorkflowRunId: string; status: string } | null> {
  const targetRows = await db.select({ id: workflowRuns.id, createdAt: workflowRuns.createdAt }).from(workflowRuns).where(and(
    eq(workflowRuns.id, workflowRunId), eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId),
  )).limit(1);
  const target = targetRows[0];
  if (!target) return null;
  const newerRows = await db.select({ id: workflowRuns.id, status: workflowRuns.status }).from(workflowRuns).where(and(
    eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId), ne(workflowRuns.id, workflowRunId),
    inArray(workflowRuns.status, ["running", "queued"]), gte(workflowRuns.createdAt, target.createdAt),
  )).limit(1);
  const newer = newerRows[0];
  return newer ? { newerWorkflowRunId: newer.id, status: newer.status } : null;
}
