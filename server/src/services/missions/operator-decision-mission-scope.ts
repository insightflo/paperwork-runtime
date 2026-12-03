import { and, eq, inArray, or, sql } from "drizzle-orm";
import { issues, missions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { z } from "zod";
import { conflict, HttpError } from "../../errors.js";
import { lockMissionTerminalFence, type MissionTerminalCleanupDb } from "./terminal-cleanup-fence.js";
import { canonicalUuidText } from "./mission-identity.js";
import { OWNER_HUMAN_LAYER } from "./owner-human-request-contract.js";

function canonicalIds(values: unknown[]) {
  return [...new Set(values.map(canonicalUuidText).filter((value): value is string => Boolean(value)))];
}

/**
 * Resolve only schema-supported UUID links. Non-UUID normalized text remains valid input,
 * but it is never bound to a UUID column and cannot name a mission-scoped row.
 */
export interface OperatorDecisionFenceScopeInput {
  issueId?: string | null;
  sourceContext: {
    missionId?: unknown;
    workflowRunId?: unknown;
    targetSnapshot?: {
      issueId?: unknown;
      workflowRunId?: unknown;
      stepRunId?: unknown;
    } | null;
  };
}

export type MissionLatestCompletedRunProof = {
  latestRunId: string;
  completedAt: Date;
  supersededFailedRunIds: ReadonlySet<string>;
};

type MissionRunProofRow = {
  id: string; parentRunId: string | null;
  status: string;
  createdAt: Date | null;
  startedAt: Date | null;
  completedAt: Date | null;
};
export type MissionIssueLineageRow = {
  id: string;
  status: string;
  createdAt: Date | null;
  checkoutRunId: string | null;
  executionRunId: string | null;
  executionLockedAt: Date | null;
  originKind: string | null;
  originId: string | null;
  originRunId: string | null;
};

const RUN_SUCCESS = new Set(["completed", "succeeded", "done"]);
const RUN_FAILURE = new Set(["failed", "error"]);
const RUN_CANCELLED = new Set(["aborted", "cancelled", "canceled"]);
const RUN_TERMINAL = new Set([...RUN_SUCCESS, ...RUN_FAILURE, ...RUN_CANCELLED]);
const STEP_TERMINAL = new Set(["completed", "succeeded", "done", "failed", "error", "skipped", "cancelled", "canceled"]);
const normalizeStatus = (status: string | null | undefined) => status?.trim().toLowerCase() ?? "";

export function isStaleIdleMissionPlanResidueAfterCompletedRun(
  proof: MissionLatestCompletedRunProof,
  issue: MissionIssueLineageRow,
) {
  return proof.supersededFailedRunIds.size > 0
    && issue.originKind === "mission_main_executor_plan"
    && normalizeStatus(issue.status) === "todo"
    && !issue.checkoutRunId && !issue.executionRunId && !issue.executionLockedAt
    && issue.createdAt instanceof Date && issue.createdAt.getTime() <= proof.completedAt.getTime();
}

function latestRunByMissionOrder(runs: MissionRunProofRow[]) {
  const keyed = runs.map((run) => ({ run, at: (run.createdAt ?? run.startedAt ?? run.completedAt)?.getTime() ?? 0 }));
  keyed.sort((left, right) => right.at - left.at);
  if (keyed.length > 1 && keyed[0]!.at === keyed[1]!.at) return null;
  return keyed[0]?.run ?? null;
}

/** Successful latest-run proof is available only when every mission run and latest-step state is terminal. */
export async function loadMissionLatestCompletedRunProof(
  db: MissionTerminalCleanupDb,
  companyId: string,
  missionId: string,
): Promise<MissionLatestCompletedRunProof | null> {
  const runs = await db.select({
    id: workflowRuns.id, parentRunId: workflowRuns.parentRunId, status: workflowRuns.status, createdAt: workflowRuns.createdAt,
    startedAt: workflowRuns.startedAt, completedAt: workflowRuns.completedAt,
  }).from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId)));
  if (runs.length === 0 || runs.some((run) => !RUN_TERMINAL.has(normalizeStatus(run.status)))) return null;
  const latest = latestRunByMissionOrder(runs.filter((run) => !run.parentRunId));
  if (!latest || !RUN_SUCCESS.has(normalizeStatus(latest.status)) || !latest.completedAt) return null;
  const steps = await db.select({ status: workflowStepRuns.status }).from(workflowStepRuns)
    .where(eq(workflowStepRuns.workflowRunId, latest.id));
  if (steps.some((step) => !STEP_TERMINAL.has(normalizeStatus(step.status)))) return null;
  return {
    latestRunId: latest.id,
    completedAt: latest.completedAt,
    supersededFailedRunIds: new Set(runs.filter((run) => run.id !== latest.id && RUN_FAILURE.has(normalizeStatus(run.status)))
      .map((run) => run.id)),
  };
}

function executionIssueRunId(issue: Pick<MissionIssueLineageRow, "originId" | "originRunId">) {
  const links = [issue.originRunId, issue.originId].filter((value): value is string => Boolean(value));
  return links.length > 0 && links.every((value) => value === links[0]) ? links[0]! : null;
}

function directSupersededExecutionIssue(proof: MissionLatestCompletedRunProof, issue: MissionIssueLineageRow) {
  if (issue.originKind !== "workflow_execution") return false;
  const runId = executionIssueRunId(issue);
  return !!runId && proof.supersededFailedRunIds.has(runId);
}

const toolLinkV1 = z.object({ schemaVersion: z.literal(1), kind: z.literal("tool_step"),
  workflowRunId: z.string().uuid(), stepRunId: z.string().uuid() }).strict();
const toolLinkSchema = z.union([toolLinkV1, toolLinkV1.extend({ schemaVersion: z.literal(2),
  companyId: z.string().uuid(), missionId: z.string().uuid(), anchorIssueId: z.string().uuid(),
  sourceIssueId: z.string().uuid() }).strict()]);
type ToolLink = z.infer<typeof toolLinkSchema>;
type VerifiedToolLink = ToolLink & { sourceIssueId: string };
type ToolLinkBatch = {
  stepRunPairs: ReadonlySet<string>;
  sourceIssues: ReadonlyMap<string, MissionIssueLineageRow>;
};
const pairKey = (runId: string, stepRunId: string) => `${runId}:${stepRunId}`;
const uuidKey = (value: string) => canonicalUuidText(value) ?? value;

function toolLinkIdentity(row: typeof workflowTransitionEvents.$inferSelect,
  issue: MissionIssueLineageRow, companyId: string, missionId: string, proof: MissionLatestCompletedRunProof): VerifiedToolLink | null {
  const parsed = toolLinkSchema.safeParse(row.payload);
  if (!parsed.success) return null;
  const value = parsed.data;
  const sourceIssue = z.string().uuid().safeParse(issue.originId);
  if (!sourceIssue.success) return null;
  const sourceIssueId = sourceIssue.data;
  if (row.companyId !== companyId || row.missionId !== missionId || row.issueId !== issue.id
    || row.eventType !== "owner_tool_recovery_target_v1" || row.layer !== OWNER_HUMAN_LAYER
    || row.workflowRunId !== value.workflowRunId || row.workflowStepRunId !== value.stepRunId
    || !proof.supersededFailedRunIds.has(value.workflowRunId)) return null;
  if (value.schemaVersion === 1) {
    return row.idempotencyKey === `owner-tool-card:${value.stepRunId}` ? { ...value, sourceIssueId } : null;
  }
  if (value.sourceIssueId !== sourceIssueId) return null;
  return value.companyId === companyId && value.missionId === missionId && value.anchorIssueId === issue.id
    && row.idempotencyKey === `owner-tool-card:v2:${value.stepRunId}:${issue.id}` ? { ...value, sourceIssueId } : null;
}

function exactToolRecoveryLink(row: typeof workflowTransitionEvents.$inferSelect,
  issue: MissionIssueLineageRow, companyId: string, missionId: string, proof: MissionLatestCompletedRunProof,
  batch: ToolLinkBatch) {
  const link = toolLinkIdentity(row, issue, companyId, missionId, proof);
  if (!link || !batch.stepRunPairs.has(pairKey(link.workflowRunId, link.stepRunId))) return false;
  const source = batch.sourceIssues.get(uuidKey(link.sourceIssueId));
  return source?.originKind === "mission_main_executor_oversight";
}

/** Batch structured-lineage classifier; malformed or multiple tool links fail closed by remaining unsettled work. */
export async function classifySupersededFailedRunMissionIssueIds(
  db: MissionTerminalCleanupDb,
  companyId: string,
  missionId: string,
  proof: MissionLatestCompletedRunProof,
  allOpenIssues: readonly MissionIssueLineageRow[],
): Promise<ReadonlySet<string>> {
  const superseded = new Set<string>();
  const directIssueIds = new Set<string>();
  for (const issue of allOpenIssues) {
    if (!directSupersededExecutionIssue(proof, issue)) continue;
    directIssueIds.add(issue.id);
    superseded.add(issue.id);
  }
  const unblockIssues = allOpenIssues.filter((issue) => issue.originKind === "mission_main_executor_unblock");
  for (const issue of unblockIssues) {
    if (issue.originId && directIssueIds.has(issue.originId)) superseded.add(issue.id);
  }
  const toolIssueIds = unblockIssues.map((issue) => issue.id);
  if (toolIssueIds.length === 0 || proof.supersededFailedRunIds.size === 0) return superseded;
  const rows = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.missionId, missionId),
    inArray(workflowTransitionEvents.issueId, toolIssueIds),
    or(
      eq(workflowTransitionEvents.eventType, "owner_tool_recovery_target_v1"),
      sql`${workflowTransitionEvents.payload}->>'kind' = 'tool_step'`,
      sql`${workflowTransitionEvents.idempotencyKey} like 'owner-tool-card:%'`,
    ),
  ));
  const rowsByIssue = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.issueId) continue;
    rowsByIssue.set(row.issueId, [...(rowsByIssue.get(row.issueId) ?? []), row]);
  }
  const candidates: { row: typeof rows[number]; issue: MissionIssueLineageRow; link: VerifiedToolLink }[] = [];
  for (const issue of unblockIssues) {
    const links = rowsByIssue.get(issue.id) ?? [];
    if (links.length !== 1) continue;
    const link = toolLinkIdentity(links[0]!, issue, companyId, missionId, proof);
    if (link) candidates.push({ row: links[0]!, issue, link });
  }
  if (candidates.length === 0) return superseded;
  const stepIds = [...new Set(candidates.map(({ link }) => link.stepRunId))];
  const supersededRunIds = [...proof.supersededFailedRunIds];
  const stepRows = await db.select({ id: workflowStepRuns.id, workflowRunId: workflowStepRuns.workflowRunId })
    .from(workflowStepRuns).where(and(
      inArray(workflowStepRuns.id, stepIds), inArray(workflowStepRuns.workflowRunId, supersededRunIds),
    ));
  const stepRunPairs = new Set(stepRows.map((step) => pairKey(step.workflowRunId, step.id)));
  const sourceIds = [...new Set(candidates.map(({ link }) => link.sourceIssueId))];
  const sourceRows = sourceIds.length === 0 ? [] : await db.select({
    id: issues.id, status: issues.status, createdAt: issues.createdAt, checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId, executionLockedAt: issues.executionLockedAt,
    originKind: issues.originKind, originId: issues.originId, originRunId: issues.originRunId,
  }).from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.missionId, missionId),
    eq(issues.originKind, "mission_main_executor_oversight"), inArray(issues.id, sourceIds),
  ));
  const batch = { stepRunPairs, sourceIssues: new Map(sourceRows.map((source) => [uuidKey(source.id), source])) };
  for (const { row, issue } of candidates) {
    if (exactToolRecoveryLink(row, issue, companyId, missionId, proof, batch)) superseded.add(issue.id);
  }
  return superseded;
}

/** Operator-visible recovery cards are closed once the mission's unique latest run is a completed success. */
export async function assertMissionLatestCompletedRunRejectsOperatorDecision(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  missionId: string,
): Promise<void> {
  if (await loadMissionLatestCompletedRunProof(tx, companyId, missionId)) {
    throw conflict("mission_terminal_operator_decision_rejected", {
      reason: "mission_latest_workflow_run_completed",
      missionId,
    });
  }
}

export async function resolveOperatorDecisionFenceMissionIds(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  input: OperatorDecisionFenceScopeInput,
) {
  const missionsOut = new Set<string>();
  const directMission = canonicalUuidText(input.sourceContext.missionId);
  if (directMission) missionsOut.add(directMission);
  const snapshot = input.sourceContext.targetSnapshot ?? null;

  const issueIds = canonicalIds([input.issueId, snapshot?.issueId]);
  if (issueIds.length > 0) {
    const rows = await tx.select({ missionId: issues.missionId }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }

  const runIds = canonicalIds([input.sourceContext.workflowRunId, snapshot?.workflowRunId]);
  if (runIds.length > 0) {
    const rows = await tx.select({ missionId: workflowRuns.missionId }).from(workflowRuns)
      .where(and(eq(workflowRuns.companyId, companyId), inArray(workflowRuns.id, runIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }

  const stepIds = canonicalIds([snapshot?.stepRunId]);
  if (stepIds.length > 0) {
    const rows = await tx.select({ missionId: workflowRuns.missionId }).from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .where(and(eq(workflowRuns.companyId, companyId), inArray(workflowStepRuns.id, stepIds)));
    for (const row of rows) if (row.missionId) missionsOut.add(row.missionId);
  }
  return [...missionsOut].sort();
}

/** Lock every supported linked mission in deterministic order; replay lookup may happen before terminal validation. */
export async function lockOperatorDecisionMissionFences(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  input: OperatorDecisionFenceScopeInput,
) {
  const missionIds = await resolveOperatorDecisionFenceMissionIds(tx, companyId, input);
  for (const missionId of missionIds) await lockMissionTerminalFence(tx, companyId, missionId);
  return missionIds;
}

export async function assertOperatorDecisionMissionsOpen(
  tx: MissionTerminalCleanupDb,
  companyId: string,
  missionIds: string[],
) {
  if (missionIds.length === 0) return;
  const rows = await tx.select({ status: missions.status }).from(missions)
    .where(and(eq(missions.companyId, companyId), inArray(missions.id, missionIds)));
  if (rows.some((row) => row.status === "completed" || row.status === "cancelled")) {
    throw conflict("mission_terminal_operator_decision_rejected");
  }
}

/** Producers that defer generic errors must rethrow this one so rejection stays visible. */
export function isMissionTerminalOperatorDecisionRejection(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.message === "mission_terminal_operator_decision_rejected";
}
