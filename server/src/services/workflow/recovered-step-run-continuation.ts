import { and, desc, eq, is, ne } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import {
  missions,
  workflowRecoveryAuthorities,
  workflowRuns,
  workflowStepRuns,
  workflowTerminalDecisions,
  type Db,
} from "@paperwork/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { continueCheckpointRun } from "./checkpoint-coarse-recovery.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import {
  replacementBudgetBlocked,
  replacementExecutionInFlight,
} from "./replacement-execution-safety.js";
import { discoverWorkflowChildStart } from "./workflow-child-discovery.js";
import {
  syncWorkflowRunForIssue as syncWorkflowRunForIssueCore,
  syncWorkflowRunState,
} from "./workflow-run-sync-core.js";
import type { WorkflowSyncSource } from "./workflow-sync-source.js";

type FailedStepCandidate = {
  runId: string;
  stepRunId: string;
  companyId: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

async function loadFailedStepCandidates(db: Db, issueId: string): Promise<FailedStepCandidate[]> {
  return db.select({
    runId: workflowStepRuns.workflowRunId,
    stepRunId: workflowStepRuns.id,
    companyId: workflowRuns.companyId,
  })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(
      eq(workflowStepRuns.issueId, issueId),
      eq(workflowRuns.status, "failed"),
      ne(workflowStepRuns.status, "completed"),
    ));
}

async function latestFailedTerminalDecision(db: Db, companyId: string, runId: string) {
  const rows = await db.select({
    policyCause: workflowTerminalDecisions.policyCause,
    decidedAuthorityVersion: workflowTerminalDecisions.decidedAuthorityVersion,
  })
    .from(workflowTerminalDecisions)
    .where(and(
      eq(workflowTerminalDecisions.companyId, companyId),
      eq(workflowTerminalDecisions.workflowRunId, runId),
      eq(workflowTerminalDecisions.decision, "failed"),
    ))
    .orderBy(desc(workflowTerminalDecisions.decidedAuthorityVersion))
    .limit(1);
  return rows[0] ?? null;
}

async function hasReplacementAuthority(db: Db, companyId: string, runId: string) {
  const rows = await db.select({ id: workflowRecoveryAuthorities.id })
    .from(workflowRecoveryAuthorities)
    .where(and(
      eq(workflowRecoveryAuthorities.companyId, companyId),
      eq(workflowRecoveryAuthorities.workflowRunId, runId),
      eq(workflowRecoveryAuthorities.recoveryKind, "replacement_from_start_v1"),
    ))
    .limit(1);
  return rows.length > 0;
}

function warnSkipped(candidate: FailedStepCandidate, issueId: string, error: unknown) {
  logger.warn({
    err: error,
    runId: candidate.runId,
    stepRunId: candidate.stepRunId,
    issueId,
  }, "recovered step auto-continuation skipped");
}

async function continueFailedRunAfterStepRecovery(
  db: Db,
  candidate: FailedStepCandidate,
  issueId: string,
  source: WorkflowSyncSource,
): Promise<void> {
  const { runId, stepRunId, companyId } = candidate;
  const [completedStep] = await db.select({ status: workflowStepRuns.status })
    .from(workflowStepRuns)
    .where(eq(workflowStepRuns.id, stepRunId))
    .limit(1);
  if (completedStep?.status !== "completed") return;

  const childStart = await discoverWorkflowChildStart(db, runId);
  if (childStart.kind !== "plain" || await hasReplacementAuthority(db, companyId, runId)) return;

  const [run] = await db.select().from(workflowRuns)
    .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.companyId, companyId)))
    .limit(1);
  if (!run || run.status !== "failed" || !run.missionId) return;

  const [mission] = await db.select({
    status: missions.status,
    ownerAgentId: missions.ownerAgentId,
  })
    .from(missions)
    .where(and(eq(missions.id, run.missionId), eq(missions.companyId, companyId)))
    .limit(1);
  if (mission?.status !== "active") return;

  const terminalDecision = await latestFailedTerminalDecision(db, companyId, runId);
  if (terminalDecision?.policyCause !== "outcome_convergence"
    || terminalDecision.decidedAuthorityVersion !== run.dispatchAuthorityVersion) return;

  const rows = await db.select().from(workflowStepRuns)
    .where(eq(workflowStepRuns.workflowRunId, runId));
  if (rows.some((row) => row.status === "failed")) return;
  if (!rows.some((row) => row.status === "skipped" && asRecord(row.metadata).failureCascadeSkipped === true)) return;
  if (await replacementExecutionInFlight(db, companyId, runId, rows)) return;
  if (await replacementBudgetBlocked(db, companyId, mission.ownerAgentId)) return;

  const definition = await loadExecutionDefinition(db, runId, { requireHistorical: false });
  const steps = definition.steps;
  const { assertWorkflowToolReadinessForSteps } = await import("./admission-tool-readiness.js");
  await assertWorkflowToolReadinessForSteps(db, { companyId, steps });
  const outcome = await continueCheckpointRun(db, { runId, companyId, steps });
  if (!outcome.shouldSync || outcome.reopenedStepRunIds.length === 0) return;

  await syncWorkflowRunState(db, outcome.runId, source);
  await logActivity(db, {
    companyId,
    actorType: "system",
    actorId: "recovered-step-continuation",
    action: "workflow_run.recovered_step_auto_continued",
    entityType: "workflow_run",
    entityId: outcome.runId,
    details: {
      runId: outcome.runId,
      recoveredIssueId: issueId,
      reopenedStepRunIds: outcome.reopenedStepRunIds,
    },
  });
}

export async function syncWorkflowRunForIssue(
  db: Db,
  issueId: string,
  source: WorkflowSyncSource = "workflow_sync",
) {
  let preFailedCandidates: FailedStepCandidate[] = [];
  if (!is(db, PgTransaction)) {
    try {
      preFailedCandidates = await loadFailedStepCandidates(db, issueId);
    } catch (error) {
      logger.warn({ err: error, issueId }, "recovered step auto-continuation precheck failed");
    }
  }
  const results = await syncWorkflowRunForIssueCore(db, issueId, source);
  for (const candidate of preFailedCandidates) {
    try {
      await continueFailedRunAfterStepRecovery(db, candidate, issueId, source);
    } catch (error) {
      warnSkipped(candidate, issueId, error);
    }
  }
  return results;
}

export async function maybeContinueFailedRunForClosedIssue(
  db: Db,
  issueId: string,
  source: WorkflowSyncSource,
) {
  if (is(db, PgTransaction)) return null;
  try {
    const candidates = await loadFailedStepCandidates(db, issueId);
    if (candidates.length === 0) return null;
    return await syncWorkflowRunForIssue(db, issueId, source);
  } catch (error) {
    logger.warn({ err: error, issueId }, "closed-issue failed-run continuation skipped");
    return null;
  }
}
