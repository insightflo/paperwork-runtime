import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns, issueComments, issues, missionPlanArtifacts, missionPlanDecisionSubmissions,
  missionPlanQaVerdicts, operatorDecisions, schedules, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import type { MissionRow } from "../missions.js";
import { lifecycleInFlightClause } from "../heartbeat-finalization/lifecycle-active.js";
import { listMissionScopedWakesAndHeartbeats } from "./governance-wakeup-requests.js";
import { isRejectedMissionPlanDecisionSubmissionStatus } from "./mission-plan-decision-ledger.js";
import { readPlanQaVerdict } from "./mission-plan-qa-completion-gate.js";
import { readPlanQaRef } from "./owner-plan-qa-consumers.js";
import { runMissionTerminalCleanup, type MissionTerminalCleanupDb } from "./terminal-cleanup-fence.js";
import { operatorDecisionMissionLinkPredicates } from "./mission-identity.js";

const RUN_SUCCESS = new Set(["completed", "succeeded", "done"]);
const RUN_FAILURE = new Set(["failed", "error"]);
const RUN_CANCELLED = new Set(["aborted", "cancelled", "canceled"]);
const STEP_TERMINAL = new Set(["completed", "succeeded", "done", "failed", "error", "skipped", "cancelled", "canceled"]);
const ISSUE_TERMINAL = new Set(["done", "cancelled", "completed"]);
const DIRECT_LIVE_WAKES = new Set(["queued", "claimed", "deferred_issue_execution"]);
const CLOSEOUT_GRACE_MS = 60 * 60 * 1000;
const MAX_SQLSTATE_CAUSE_DEPTH = 5;
class CloseoutConflict extends Error {}

type CloseoutTx = MissionTerminalCleanupDb;
type OversightCloser = (mission: MissionRow, completedAt: Date, executor?: MissionTerminalCleanupDb) => Promise<void>;
type RunRow = { id: string; status: string; createdAt: Date | null; startedAt: Date | null; completedAt: Date | null };

function norm(value: string | null | undefined) {
  return value?.trim().toLowerCase() ?? "";
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function hasSerializationSqlState(error: unknown, depth = 0, seen = new Set<unknown>()): boolean {
  if (depth > MAX_SQLSTATE_CAUSE_DEPTH || error == null || seen.has(error) || typeof error !== "object") return false;
  seen.add(error);
  const candidate = error as { code?: unknown; cause?: unknown };
  return candidate.code === "40001" || hasSerializationSqlState(candidate.cause, depth + 1, seen);
}
function latestByRunOrder(runs: RunRow[]) {
  const keyed = runs.map((run) => ({ run, at: (run.createdAt ?? run.startedAt ?? run.completedAt)?.getTime() ?? 0 }));
  keyed.sort((a, b) => b.at - a.at);
  if (keyed.length > 1 && keyed[0].at === keyed[1].at) return null;
  return keyed[0]?.run ?? null;
}
function pushTime(times: number[], ...values: Array<Date | null | undefined>) {
  for (const value of values) if (value instanceof Date) times.push(value.getTime());
}
async function probeLatestSuccessfulRun(db: Db, mission: MissionRow) {
  const rows = await db.select({
    id: workflowRuns.id, status: workflowRuns.status, createdAt: workflowRuns.createdAt,
    startedAt: workflowRuns.startedAt, completedAt: workflowRuns.completedAt,
  }).from(workflowRuns).where(and(eq(workflowRuns.companyId, mission.companyId), eq(workflowRuns.missionId, mission.id)));
  const latest = latestByRunOrder(rows);
  return latest && RUN_SUCCESS.has(norm(latest.status)) && latest.completedAt ? latest : null;
}

async function evaluateAndClosePlans(tx: CloseoutTx, input: {
  mission: MissionRow;
  latestRunId: string;
  completedAt: Date;
  now: Date;
}): Promise<boolean> {
  const { mission } = input;
  const companyId = mission.companyId;
  const missionId = mission.id;
  const runs = await tx.select({
    id: workflowRuns.id, status: workflowRuns.status, createdAt: workflowRuns.createdAt,
    startedAt: workflowRuns.startedAt, completedAt: workflowRuns.completedAt,
  }).from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId)));
  if (runs.length === 0) return false;
  if (runs.some((run) => ![...RUN_SUCCESS, ...RUN_FAILURE, ...RUN_CANCELLED].includes(norm(run.status)))) return false;
  const latest = latestByRunOrder(runs);
  if (!latest || latest.id !== input.latestRunId || !RUN_SUCCESS.has(norm(latest.status)) || !latest.completedAt) return false;
  if (latest.completedAt.getTime() !== input.completedAt.getTime()) return false;

  const runIds = runs.map((run) => run.id);
  const steps = await tx.select({
    id: workflowStepRuns.id,
    status: workflowStepRuns.status,
    startedAt: workflowStepRuns.startedAt,
    completedAt: workflowStepRuns.completedAt,
    evidenceReadyAt: workflowStepRuns.evidenceReadyAt,
    dispatchReadyAt: workflowStepRuns.dispatchReadyAt,
    lastDispatchAttemptAt: workflowStepRuns.lastDispatchAttemptAt,
    lastDispatchAcceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
    lastDispatchErrorAt: workflowStepRuns.lastDispatchErrorAt,
  }).from(workflowStepRuns).where(inArray(workflowStepRuns.workflowRunId, runIds));
  if (steps.some((step) => !STEP_TERMINAL.has(norm(step.status)))) return false;
  const stepIds = steps.map((step) => step.id);

  const missionIssues = await tx.select().from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.missionId, missionId)));
  const openIssues = missionIssues.filter((issue) => !ISSUE_TERMINAL.has(norm(issue.status)));
  if (openIssues.some((issue) => issue.hiddenAt)) return false;
  const candidates = [];
  for (const issue of openIssues) {
    if (issue.originKind === "mission_main_executor_oversight") continue;
    if (issue.originKind === "mission_main_executor_plan" && norm(issue.status) === "todo"
      && !issue.checkoutRunId && !issue.executionRunId && !issue.executionLockedAt) {
      candidates.push(issue);
      continue;
    }
    return false;
  }
  if (candidates.length === 0) return false;

  const artifacts = await tx.select().from(missionPlanArtifacts)
    .where(and(eq(missionPlanArtifacts.companyId, companyId), eq(missionPlanArtifacts.missionId, missionId)));
  const activeArtifacts = artifacts.filter((artifact) => artifact.status === "active");
  if (activeArtifacts.length !== 1) return false;
  const active = activeArtifacts[0];
  const activeRefs = record(active.refs);
  const ownerDecision = record(activeRefs.ownerPlanDecision);
  const paqoWorkflow = record(activeRefs.paqoWorkflow);
  const replacementIssueId = text(ownerDecision.planningIssueId);
  const activeHash = text(ownerDecision.decisionHash);
  if (!replacementIssueId || !activeHash || activeHash !== text(paqoWorkflow.decisionHash)) return false;
  if (text(paqoWorkflow.workflowRunId) !== latest.id || paqoWorkflow.awaitingBoardStart === true) return false;
  const planQaRef = readPlanQaRef(activeRefs);
  if (!planQaRef || planQaRef.decisionHash !== activeHash || planQaRef.status !== "pass" || planQaRef.verdict !== "pass") return false;
  const scopedQaRows = await tx.select({
    verdict: missionPlanQaVerdicts.verdict,
    createdAt: missionPlanQaVerdicts.createdAt,
    updatedAt: missionPlanQaVerdicts.updatedAt,
  }).from(missionPlanQaVerdicts)
    .where(and(
      eq(missionPlanQaVerdicts.companyId, companyId),
      eq(missionPlanQaVerdicts.missionId, missionId),
      eq(missionPlanQaVerdicts.missionPlanArtifactId, active.id),
      eq(missionPlanQaVerdicts.planQaIssueId, planQaRef.issueId),
      eq(missionPlanQaVerdicts.decisionHash, activeHash),
      isNull(missionPlanQaVerdicts.sourceCommentId),
    ));
  if (!scopedQaRows.some((row) => row.verdict === "pass")) return false;
  const verifiedQa = await readPlanQaVerdict({
    db: tx as Db,
    companyId,
    missionId,
    missionPlanArtifactId: active.id,
    planQaIssueId: planQaRef.issueId,
    decisionHash: activeHash,
  });
  if (verifiedQa?.verdict !== "pass") return false;
  if (Array.isArray(activeRefs.revisionBlockedUnits) && activeRefs.revisionBlockedUnits.length > 0) return false;
  const replacement = missionIssues.find((issue) => issue.id === replacementIssueId);
  if (!replacement || replacement.originKind !== "mission_main_executor_plan" || !ISSUE_TERMINAL.has(norm(replacement.status))) return false;

  const submissions = await tx.select().from(missionPlanDecisionSubmissions)
    .where(and(eq(missionPlanDecisionSubmissions.companyId, companyId), eq(missionPlanDecisionSubmissions.missionId, missionId)));
  const structuredRows = (issueId: string) => submissions.filter((row) => row.planningIssueId === issueId
    && row.sourceCommentId === null && !isRejectedMissionPlanDecisionSubmissionStatus(row.status));
  const replacementRows = structuredRows(replacementIssueId);
  if (replacementRows.length !== 1 || replacementRows[0].decisionHash !== activeHash || replacementRows[0].status !== "recorded") return false;
  for (const candidate of candidates) {
    if (candidate.id === replacementIssueId) return false;
    const olderRows = structuredRows(candidate.id);
    if (olderRows.length !== 1 || olderRows[0].status !== "recorded") return false;
    const olderHash = olderRows[0].decisionHash;
    const olderArtifacts = artifacts.filter((artifact) => {
      const decision = record(record(artifact.refs).ownerPlanDecision);
      return decision.planningIssueId === candidate.id && decision.decisionHash === olderHash;
    });
    if (olderArtifacts.length !== 1) return false;
    const older = olderArtifacts[0];
    if (older.id === active.id || older.status !== "superseded" || older.revision >= active.revision) return false;
  }

  const issueIds = missionIssues.map((issue) => issue.id);
  const { wakes, hearts } = await listMissionScopedWakesAndHeartbeats(tx as Db, {
    companyId, missionId, issueIds, stepIds, workflowRunIds: runIds,
  });
  const liveWakes = wakes.filter((wake) => DIRECT_LIVE_WAKES.has(norm(wake.status)) || norm(wake.status) === "coalesced");
  if (liveWakes.some((wake) => DIRECT_LIVE_WAKES.has(norm(wake.status)))) return false;
  if (liveWakes.some((wake) => norm(wake.status) === "coalesced" && !wake.runId)) return false;
  const coalescedRunIds = liveWakes.map((wake) => wake.runId).filter((id): id is string => Boolean(id));
  const inFlight = await lifecycleInFlightClause(tx as Db);
  if (coalescedRunIds.length > 0) {
    const liveCoalesced = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, coalescedRunIds), inFlight)).limit(1);
    if (liveCoalesced.length > 0) return false;
  }
  if (hearts.length > 0) {
    const liveHearts = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, hearts.map((heart) => heart.id)), inFlight)).limit(1);
    if (liveHearts.length > 0) return false;
  }

  const enabledSchedules = await tx.select({ id: schedules.id }).from(schedules)
    .where(and(eq(schedules.companyId, companyId), eq(schedules.missionId, missionId), eq(schedules.enabled, true))).limit(1);
  if (enabledSchedules.length > 0) return false;
  const decisionConditions = operatorDecisionMissionLinkPredicates(companyId, missionId);
  if (issueIds.length > 0) decisionConditions.push(inArray(operatorDecisions.issueId, issueIds));
  const decisionRows = await tx.select({
    id: operatorDecisions.id,
    status: operatorDecisions.status,
    createdAt: operatorDecisions.createdAt,
    updatedAt: operatorDecisions.updatedAt,
    resolvedAt: operatorDecisions.resolvedAt,
    cancelledAt: operatorDecisions.cancelledAt,
  }).from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, companyId),
    sql`(${sql.join(decisionConditions, sql` OR `)})`,
  ));
  if (decisionRows.some((row) => norm(row.status) === "pending")) return false;

  const times: number[] = [];
  pushTime(times, active.createdAt, active.updatedAt);
  for (const run of runs) pushTime(times, run.startedAt, run.completedAt);
  for (const row of scopedQaRows) pushTime(times, row.createdAt, row.updatedAt);
  for (const artifact of artifacts) pushTime(times, artifact.createdAt, artifact.updatedAt);
  for (const issue of missionIssues) pushTime(times, issue.createdAt, issue.updatedAt, issue.executionLockedAt, issue.lastOperatorInstructionAt);
  for (const row of submissions) pushTime(times, row.createdAt, row.updatedAt);
  for (const step of steps) pushTime(times, step.startedAt, step.completedAt, step.evidenceReadyAt, step.dispatchReadyAt,
    step.lastDispatchAttemptAt, step.lastDispatchAcceptedAt, step.lastDispatchErrorAt);
  for (const wake of wakes) pushTime(times, wake.createdAt, wake.updatedAt, wake.requestedAt, wake.claimedAt, wake.finishedAt);
  for (const heart of hearts) pushTime(times, heart.createdAt, heart.updatedAt, heart.startedAt, heart.finishedAt,
    heart.settledAt, heart.terminalDecidedAt);
  for (const row of decisionRows) pushTime(times, row.createdAt, row.updatedAt, row.resolvedAt, row.cancelledAt);
  if (issueIds.length > 0) {
    const comments = await tx.select({ createdAt: issueComments.createdAt, updatedAt: issueComments.updatedAt })
      .from(issueComments).where(inArray(issueComments.issueId, issueIds));
    for (const comment of comments) pushTime(times, comment.createdAt, comment.updatedAt);
  }
  const lastRelevantActivity = Math.max(...times, 0);
  if (input.now.getTime() - lastRelevantActivity < CLOSEOUT_GRACE_MS) return false;

  const orderedCandidates = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
  for (const candidate of orderedCandidates) {
    const closed = await tx.update(issues)
      .set({ status: "done", completedAt: input.completedAt, updatedAt: input.now })
      .where(and(eq(issues.companyId, companyId), eq(issues.missionId, missionId), eq(issues.id, candidate.id), eq(issues.status, "todo")))
      .returning({ id: issues.id });
    if (closed.length !== 1) throw new CloseoutConflict("superseded plan closeout conflict");
  }
  const auditIds = orderedCandidates.map((candidate) => candidate.id);
  await tx.insert(issueComments).values({
    companyId,
    issueId: orderedCandidates[0].id,
    body: `system audit: superseded executor plan closeout settled mission ${missionId}; planningIssueIds=${auditIds.join(",")}; replacementPlanningIssueId=${replacementIssueId}; decisionHash=${activeHash}; workflowRunId=${latest.id}`,
  });
  await tx.insert(activityLog).values({
    companyId,
    actorType: "system",
    actorId: "mission-superseded-plan-closeout",
    action: "mission.superseded_executor_plan_closed",
    entityType: "mission",
    entityId: missionId,
    details: {
      schemaVersion: 1,
      planningIssueIds: auditIds,
      replacementPlanningIssueId: replacementIssueId,
      decisionHash: activeHash,
      workflowRunId: latest.id,
      missionPlanArtifactId: active.id,
      revision: active.revision,
    },
  });
  return true;
}

export async function settleMissionWithSupersededExecutorPlans(
  db: Db,
  mission: MissionRow,
  completeOpenMissionOversightIfSettled: OversightCloser,
  nowInput: Date = new Date(),
): Promise<MissionRow | null> {
  const probe = await probeLatestSuccessfulRun(db, mission);
  if (!probe?.completedAt) return null;
  const now = nowInput;
  const updates: Partial<MissionRow> = { status: "completed", completedAt: probe.completedAt, updatedAt: now };
  try {
    const settled = await runMissionTerminalCleanup(db, {
      companyId: mission.companyId,
      missionId: mission.id,
      status: "completed",
      now,
      completedAt: probe.completedAt,
      missionSnapshot: mission,
      pendingMissionUpdates: updates,
      completeOpenMissionOversightIfSettled,
      missionFence: true,
      beforeTerminalCleanup: (tx) => evaluateAndClosePlans(tx, {
        mission,
        latestRunId: probe.id,
        completedAt: probe.completedAt!,
        now,
      }),
    });
    if (settled.aborted) return null;
    return { ...mission, ...updates };
  } catch (error) {
    if (error instanceof CloseoutConflict || hasSerializationSqlState(error)) return null;
    throw error;
  }
}
