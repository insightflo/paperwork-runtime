import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  activityLog,
  effectIntents,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  issues,
  missionPlanArtifacts,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperwork/db";
import { redactForEgress } from "../judgment/redact.js";
import { redactPromptSecrets } from "../prompt-redaction-guard.js";

export type RecoveryAnalysisTarget = {
  companyId: string;
  missionId: string;
  workflowRunId?: string | null;
  stepRunId?: string | null;
  stepId?: string | null;
  errorCode?: string | null;
  resourceRef?: string | null;
};

export type RecoveryAnalystInput = {
  target: RecoveryAnalysisTarget & { workflowRunId: string | null; stepRunId: string | null };
  failure: {
    stepId: string;
    errorCode: string;
    resourceRef: string;
    fingerprint: string;
    status: string;
    summary: string | null;
  };
  mission: Record<string, unknown>;
  plan: Record<string, unknown> | null;
  workflowDefinition: Record<string, unknown> | null;
  workflowRun: Record<string, unknown> | null;
  stepRuns: unknown[];
  issues: unknown[];
  heartbeatFailures: unknown[];
  artifactLedger: unknown[];
  cmsIntentState: unknown[];
  operatorCards: unknown[];
  recoveryActivities: unknown[];
  supervisionComments: unknown[];
};

const SECRET_KEY = /(secret|token|api[-_]?key|authorization|password|credential|cookie|env)/i;
const CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

function boundedString(value: string, max = 1_200): string {
  return redactPromptSecrets(value).sanitized.replace(CONTROL, " ").slice(0, max);
}

type HeartbeatDiagnosticRow = {
  id: string;
  status: string;
  errorCode: string | null;
  exitCode: number | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  error: string | null;
};

function projectHeartbeatDiagnostic(row: HeartbeatDiagnosticRow) {
  return {
    id: row.id,
    status: row.status,
    errorCode: row.errorCode,
    exitCode: row.exitCode,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    error: row.error,
  };
}

function maskValue(value: unknown, key = "", depth = 0): unknown {
  if (SECRET_KEY.test(key)) return "[masked-key]";
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return boundedString(value);
  if (value instanceof Date) return value.toISOString();
  if (depth >= 7) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 12).map((entry) => maskValue(entry, "", depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
      out[childKey] = maskValue(child, childKey, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function maskRecoveryEvidence<T>(value: T): T {
  const keyed = maskValue(value);
  const redacted = redactForEgress(keyed);
  if (redacted.status === "error") return maskValue(value) as T;
  return redacted.redacted as T;
}

function token(value: unknown, max = 160): string {
  return boundedString(String(value ?? ""), max)
    .replace(/[{}\[\]"\\`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const RECOVERY_ANALYST_PROMPT_VERSION = "ko-v1";

export function buildRecoveryFailureFingerprint(input: {
  stepId: string;
  errorCode?: string | null;
  resourceRef?: string | null;
  promptVersion?: string;
}): string {
  const step = token(input.stepId, 120) || "unknown-step";
  const code = token(input.errorCode, 120) || "unknown-error";
  const resource = token(input.resourceRef, 160) || "unknown-resource";
  const promptVersion = input.promptVersion ?? RECOVERY_ANALYST_PROMPT_VERSION;
  return `${step}|${code}|${resource}|${promptVersion}`;
}

async function latestWorkflowRun(db: Db, target: RecoveryAnalysisTarget) {
  if (target.workflowRunId) {
    const [row] = await db.select().from(workflowRuns).where(and(
      eq(workflowRuns.id, target.workflowRunId),
      eq(workflowRuns.companyId, target.companyId),
      eq(workflowRuns.missionId, target.missionId),
    )).limit(1);
    return row ?? null;
  }
  const [row] = await db.select().from(workflowRuns).where(and(
    eq(workflowRuns.companyId, target.companyId),
    eq(workflowRuns.missionId, target.missionId),
    inArray(workflowRuns.status, ["failed", "cancelled"]),
  )).orderBy(desc(workflowRuns.createdAt)).limit(1);
  return row ?? null;
}

async function selectStepRun(db: Db, runId: string | null, target: RecoveryAnalysisTarget) {
  if (target.stepRunId) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, target.stepRunId)).limit(1);
    return row ?? null;
  }
  if (!runId) return null;
  const [row] = await db.select().from(workflowStepRuns).where(and(
    eq(workflowStepRuns.workflowRunId, runId),
    inArray(workflowStepRuns.status, ["failed", "cancelled"]),
  )).orderBy(desc(workflowStepRuns.lastDispatchErrorAt)).limit(1);
  return row ?? null;
}

export async function collectRecoveryAnalystInput(
  db: Db,
  target: RecoveryAnalysisTarget,
): Promise<RecoveryAnalystInput | null> {
  const [mission] = await db.select().from(missions).where(and(
    eq(missions.id, target.missionId),
    eq(missions.companyId, target.companyId),
  )).limit(1);
  if (!mission) return null;

  let run = await latestWorkflowRun(db, target);
  const stepRun = await selectStepRun(db, run?.id ?? null, target);
  if (!stepRun) return null;
  if (run && stepRun.workflowRunId !== run.id) return null;
  if (!run) {
    const [owningRun] = await db.select().from(workflowRuns).where(and(
      eq(workflowRuns.id, stepRun.workflowRunId),
      eq(workflowRuns.companyId, target.companyId),
      eq(workflowRuns.missionId, target.missionId),
    )).limit(1);
    if (!owningRun) return null;
    run = owningRun;
  }
  const [workflowDefinition] = run?.workflowId
    ? await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId)).limit(1)
    : [null];
  const [plan] = await db.select().from(missionPlanArtifacts)
    .where(eq(missionPlanArtifacts.missionId, target.missionId))
    .orderBy(desc(missionPlanArtifacts.revision)).limit(1);

  const stepRows = run
    ? await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id)).orderBy(desc(workflowStepRuns.lastDispatchErrorAt)).limit(20)
    : [stepRun];
  const issueIds = [...new Set(stepRows.map((row) => row.issueId).filter((id): id is string => Boolean(id)))].slice(0, 20);
  const missionIssues = issueIds.length > 0
    ? await db.select().from(issues).where(and(eq(issues.companyId, target.companyId), inArray(issues.id, issueIds))).limit(20)
    : await db.select().from(issues).where(and(eq(issues.companyId, target.companyId), eq(issues.missionId, target.missionId))).orderBy(desc(issues.updatedAt)).limit(20);
  const allIssueIds = [...new Set(missionIssues.map((row) => row.id))].slice(0, 20);

  const heartbeatScope = [
    ...(allIssueIds.length > 0 ? [inArray(heartbeatRuns.issueId, allIssueIds)] : []),
    eq(heartbeatRuns.workflowStepRunId, stepRun.id),
  ];
  const heartbeatFailureRows = await db.select({
    id: heartbeatRuns.id,
    issueId: heartbeatRuns.issueId,
    workflowStepRunId: heartbeatRuns.workflowStepRunId,
    status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode,
    exitCode: heartbeatRuns.exitCode,
    startedAt: heartbeatRuns.startedAt,
    finishedAt: heartbeatRuns.finishedAt,
    error: heartbeatRuns.error,
    createdAt: heartbeatRuns.createdAt,
  }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, target.companyId),
    or(...heartbeatScope),
    inArray(heartbeatRuns.status, ["failed", "timed_out"]),
  )).orderBy(desc(heartbeatRuns.createdAt)).limit(12);

  const artifactRows = allIssueIds.length > 0
    ? await db.select().from(issueWorkProducts).where(and(eq(issueWorkProducts.companyId, target.companyId), inArray(issueWorkProducts.issueId, allIssueIds))).orderBy(desc(issueWorkProducts.createdAt)).limit(12)
    : [];
  const cmsRows = await db.select().from(effectIntents)
    .where(eq(effectIntents.companyId, target.companyId))
    .orderBy(desc(effectIntents.createdAt)).limit(10);
  const cardRows = await db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, target.companyId),
    sql`${operatorDecisions.sourceContext}->>'missionId' = ${target.missionId}`,
  )).orderBy(desc(operatorDecisions.createdAt)).limit(20);
  const activityRows = await db.select().from(activityLog).where(and(
    eq(activityLog.companyId, target.companyId),
    eq(activityLog.entityType, "mission"),
    eq(activityLog.entityId, target.missionId),
  )).orderBy(desc(activityLog.createdAt)).limit(15);
  const commentRows = allIssueIds.length > 0
    ? await db.select().from(issueComments).where(and(eq(issueComments.companyId, target.companyId), inArray(issueComments.issueId, allIssueIds))).orderBy(desc(issueComments.createdAt)).limit(12)
    : [];

  const latestHeartbeat = heartbeatFailureRows.find((row) => row.workflowStepRunId === stepRun.id) ?? heartbeatFailureRows[0] ?? null;
  const stepId = target.stepId ?? stepRun.stepId;
  const errorCode = target.errorCode ?? latestHeartbeat?.errorCode ?? "unknown-error";
  const metadataRef = typeof stepRun.metadata?.resourceRef === "string" ? stepRun.metadata.resourceRef
    : typeof stepRun.metadata?.commandKey === "string" ? stepRun.metadata.commandKey
    : typeof stepRun.metadata?.targetRef === "string" ? stepRun.metadata.targetRef
    : null;
  const resourceRef = target.resourceRef ?? metadataRef ?? stepRun.issueId ?? stepRun.id;
  const fingerprint = buildRecoveryFailureFingerprint({ stepId, errorCode, resourceRef });
  const failure = {
    stepId,
    errorCode,
    resourceRef,
    fingerprint,
    status: latestHeartbeat?.status ?? stepRun.status,
    summary: stepRun.lastDispatchErrorSummary ?? latestHeartbeat?.error ?? null,
  };

  return maskRecoveryEvidence({
    target: { ...target, workflowRunId: run?.id ?? null, stepRunId: stepRun.id },
    failure,
    mission: mission as unknown as Record<string, unknown>,
    plan: (plan ?? null) as Record<string, unknown> | null,
    workflowDefinition: (workflowDefinition ?? null) as Record<string, unknown> | null,
    workflowRun: (run ?? null) as Record<string, unknown> | null,
    stepRuns: stepRows,
    issues: missionIssues,
    heartbeatFailures: heartbeatFailureRows.map(projectHeartbeatDiagnostic),
    artifactLedger: artifactRows,
    cmsIntentState: cmsRows,
    operatorCards: cardRows,
    recoveryActivities: activityRows,
    supervisionComments: commentRows,
  });
}
