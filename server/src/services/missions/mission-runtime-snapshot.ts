// server/src/services/missions/mission-runtime-snapshot.ts
//
// Unified mission runtime snapshot for Ops/Hermes/oversight readback.
// Comments are display-only; structured runtime records remain the control source.

import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { DECISION_GATE_LAYER } from "../workflow/decision-gate-store.js";
import { operatorGuidanceSignals } from "./resume-signals.js";
import {
  MISSION_RUNTIME_SNAPSHOT_LIMITS,
  missionRuntimeSnapshotHeartbeatRunColumns,
  missionRuntimeSnapshotTransitionEventColumns,
  missionRuntimeSnapshotWorkflowRunColumns,
  missionRuntimeSnapshotWorkflowStepRunColumns,
  type MissionRuntimeSnapshotHeartbeatRunRow,
  type MissionRuntimeSnapshotWorkflowStepRunRow,
} from "./mission-runtime-snapshot-projection.js";
import {
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issues,
  missionPlanArtifacts,
  missionPlanDecisionSubmissions,
  missionPlanQaVerdicts,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

export interface MissionRuntimeSnapshot {
  missionId: string;
  dag: {
    workflowRuns: Array<Record<string, unknown>>;
    stepRuns: Array<Record<string, unknown>>;
  };
  loop: {
    transitionEvents: Array<Record<string, unknown>>;
  };
  queue: {
    wakeupRequests: Array<Record<string, unknown>>;
  };
  runs: {
    heartbeatRuns: Array<Record<string, unknown>>;
  };
  domain: {
    planSubmissions: Array<Record<string, unknown>>;
    planQaVerdicts: Array<Record<string, unknown>>;
    planArtifacts: Array<Record<string, unknown>>;
  };
  comments: {
    recentComments: Array<Record<string, unknown>>;
    controlSource: "display_only";
  };
  /** [안내 상태 기반화 2026-10-23] 오너의 “운영자 할 일” 안내 근거 — 호출 시점 실제 상태. */
  operatorGuidance: {
    resumableRuns: Array<{ workflowRunId: string; definitionHash: string }>;
    revisionBoardWaitReady: boolean;
  };
  legacyFallbackDiagnostics: Array<{
    parser: string;
    missionId: string;
    issueId?: string | null;
    runId?: string | null;
    reason: string;
  }>;
}

// ---------------------------------------------------------------------------
// Snapshot loader
// ---------------------------------------------------------------------------

export async function loadMissionRuntimeSnapshot(
  db: Db,
  input: { companyId: string; missionId: string },
): Promise<MissionRuntimeSnapshot> {
  const { companyId, missionId } = input;

  // DAG: workflow_runs + workflow_step_runs for this mission
  const workflowRunRowsPromise = db
    .select(missionRuntimeSnapshotWorkflowRunColumns)
    .from(workflowRuns)
    .where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId)))
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.workflowRuns);

  // Loop: transition_events for this mission (DAG/step/loop layer)
  const transitionEventRowsPromise = db
    .select(missionRuntimeSnapshotTransitionEventColumns)
    .from(workflowTransitionEvents)
    .where(
      and(
        eq(workflowTransitionEvents.companyId, companyId),
        eq(workflowTransitionEvents.missionId, missionId),
        ne(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
      ),
    )
    .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.transitionEvents);

  // Queue: agent_wakeup_requests for this mission (typed mission_id column from p1 Task 1C)
  const wakeupRequestRowsPromise = db
    .select()
    .from(agentWakeupRequests)
    .where(
      and(
        eq(agentWakeupRequests.companyId, companyId),
        eq(agentWakeupRequests.missionId, missionId),
      ),
    )
    .orderBy(desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.wakeupRequests);

  // Runs: heartbeat_runs linked to this mission's issues
  const missionIssueRowsPromise = db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.missionId, missionId)));

  // Domain: plan submissions + QA verdicts + plan artifacts
  const planSubmissionRowsPromise = db
    .select()
    .from(missionPlanDecisionSubmissions)
    .where(
      and(
        eq(missionPlanDecisionSubmissions.companyId, companyId),
        eq(missionPlanDecisionSubmissions.missionId, missionId),
      ),
    )
    .orderBy(desc(missionPlanDecisionSubmissions.createdAt), desc(missionPlanDecisionSubmissions.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.planSubmissions);

  const planQaVerdictRowsPromise = db
    .select()
    .from(missionPlanQaVerdicts)
    .where(
      and(
        eq(missionPlanQaVerdicts.companyId, companyId),
        eq(missionPlanQaVerdicts.missionId, missionId),
      ),
    )
    .orderBy(desc(missionPlanQaVerdicts.createdAt), desc(missionPlanQaVerdicts.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.planQaVerdicts);

  const planArtifactRowsPromise = db
    .select()
    .from(missionPlanArtifacts)
    .where(
      and(
        eq(missionPlanArtifacts.companyId, companyId),
        eq(missionPlanArtifacts.missionId, missionId),
        eq(missionPlanArtifacts.status, "active"),
      ),
    )
    .orderBy(desc(missionPlanArtifacts.revision), desc(missionPlanArtifacts.id))
    .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.planArtifacts);

  const operatorGuidancePromise = operatorGuidanceSignals(db, companyId, missionId);

  const [
    workflowRunRows,
    transitionEventRows,
    wakeupRequestRows,
    missionIssueRows,
    planSubmissionRows,
    planQaVerdictRows,
    planArtifactRows,
    operatorGuidance,
  ] = await Promise.all([
    workflowRunRowsPromise,
    transitionEventRowsPromise,
    wakeupRequestRowsPromise,
    missionIssueRowsPromise,
    planSubmissionRowsPromise,
    planQaVerdictRowsPromise,
    planArtifactRowsPromise,
    operatorGuidancePromise,
  ]);

  const stepRunRowsPromise = workflowRunRows.length > 0
    ? db
      .select(missionRuntimeSnapshotWorkflowStepRunColumns)
      .from(workflowStepRuns)
      .where(
        inArray(
          workflowStepRuns.workflowRunId,
          workflowRunRows.map((row) => row.id),
        ),
      )
      .orderBy(asc(workflowStepRuns.workflowRunId), asc(workflowStepRuns.stepId))
      .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.workflowStepRuns)
    : Promise.resolve([] as MissionRuntimeSnapshotWorkflowStepRunRow[]);

  const heartbeatRunRowsPromise = missionIssueRows.length > 0
    ? db
      .select(missionRuntimeSnapshotHeartbeatRunColumns)
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(
            heartbeatRuns.issueId,
            missionIssueRows.map((row) => row.id),
          ),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.heartbeatRuns)
    : Promise.resolve([] as MissionRuntimeSnapshotHeartbeatRunRow[]);

  // Comments: recent issue comments for this mission (display-only)
  const commentRowsPromise = missionIssueRows.length > 0
    ? db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          inArray(
            issueComments.issueId,
            missionIssueRows.map((row) => row.id),
          ),
        ),
      )
      .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
      .limit(MISSION_RUNTIME_SNAPSHOT_LIMITS.recentComments)
    : Promise.resolve([] as Array<typeof issueComments.$inferSelect>);

  const [stepRunRows, heartbeatRunRows, commentRows] = await Promise.all([
    stepRunRowsPromise,
    heartbeatRunRowsPromise,
    commentRowsPromise,
  ]);

  return {
    missionId,
    dag: {
      workflowRuns: workflowRunRows as Array<Record<string, unknown>>,
      stepRuns: stepRunRows as Array<Record<string, unknown>>,
    },
    loop: {
      transitionEvents: transitionEventRows as Array<Record<string, unknown>>,
    },
    queue: {
      wakeupRequests: wakeupRequestRows as Array<Record<string, unknown>>,
    },
    runs: {
      heartbeatRuns: heartbeatRunRows as Array<Record<string, unknown>>,
    },
    domain: {
      planSubmissions: planSubmissionRows as Array<Record<string, unknown>>,
      planQaVerdicts: planQaVerdictRows as Array<Record<string, unknown>>,
      planArtifacts: planArtifactRows as Array<Record<string, unknown>>,
    },
    comments: {
      recentComments: commentRows as Array<Record<string, unknown>>,
      controlSource: "display_only",
    },
    operatorGuidance,
    legacyFallbackDiagnostics: [],
  };
}
