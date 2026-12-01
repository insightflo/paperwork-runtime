// [P0-18] late upstream success 뒤 never-executed skipped downstream 만 해제하는 좁은 공식 재개.
// 생산자를 리셋/재실행하지 않으며, 종결 복구 권한은 한 번만 소비한다. 실행 dispatch 는 여기서 하지 않고
// pending 해제까지만 원자적으로 커밋한다 — 이후 발화는 ordinary scheduler 의 현재 사실 평가에 맡긴다.
import { and, eq } from "drizzle-orm";
import {
  missions, workflowRecoveryAuthorities, workflowRuns, workflowStepRuns,
  workflowTerminalDecisions, workflowTransitionEvents, type Db,
} from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { lockUnreplacedRun } from "./run-replacement-guard.js";
import { recoverTerminalRun, type WorkflowRecoveryAuthorityRow } from "./run-recovery-authority.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { orderedGraph } from "./failure-cascade-provenance.js";
import { buildStepRunMap } from "./dag-step-observation.js";
import { buildPredFactsMap } from "./dag-readiness-facts.js";
import { classifyStepActivation } from "./control-flow/edge-condition.js";
import { hasNeverExecutedControlFlowSkipLineage } from "./conditional-skip-revival.js";
import { reviveConditionalSkip } from "./conditional-skip-settlement.js";
import { replacementBudgetBlocked, replacementExecutionInFlight } from "./replacement-execution-safety.js";
import { normalizeRecord } from "./dag-metadata-helpers.js";

type Step = typeof workflowStepRuns.$inferSelect;
type Run = typeof workflowRuns.$inferSelect;
type Event = typeof workflowTransitionEvents.$inferSelect;

const RECOVERY_KIND = "manual_resume" as const;
const AUDIT_EVENT = "workflow_owner_skipped_downstream_resume";
const NO_PRODUCER_RETRY_REASON =
  "producer already completed; this authority only releases downstream rows proven never executed and never resets or reruns the producer";

export type SkippedDownstreamResumeInput = {
  companyId: string;
  missionId: string;
  runId: string;
  upstreamStepRunId: string;
  terminalDecisionId: string;
  expectedAuthorityVersion: number;
  expectedExecutionGeneration: number;
  expectedDispatchRequestId: string | null;
  requestReference: string;
  requestedBy: string;
  ownerAgentId: string;
  now: Date;
  validateIntent?: (tx: Db) => Promise<boolean>;
};

export type SkippedDownstreamResumeResult =
  | { kind: "resumed"; authority: WorkflowRecoveryAuthorityRow; run: Run; revivedStepRunIds: string[] }
  | { kind: "already_consumed"; authority: WorkflowRecoveryAuthorityRow }
  | { kind: "refused"; reasonCode: string };

const refused = (reasonCode: string): SkippedDownstreamResumeResult => ({ kind: "refused", reasonCode });

function terminalEventsFor(events: Event[], row: Step) {
  return events.filter((event) => event.eventType === "workflow_step_status_transition"
    && event.layer === "workflow_sync" && event.workflowStepRunId === row.id);
}

function currentTerminalEvent(events: Event[], row: Step): Event | undefined {
  const matches = terminalEventsFor(events, row).filter((event) => event.toStatus === row.status
    && event.idempotencyKey === `wf-step-status:${row.id}:${row.status}:${row.statusTransitionVersion}`
    && normalizeRecord(event.payload).transitionVersion === row.statusTransitionVersion);
  return matches.length === 1 ? matches[0] : undefined;
}

function provesLateUpstreamSuccess(events: Event[], row: Step): boolean {
  if (row.status !== "completed" || row.dispatchReadyAt === null) return false;
  const terminal = terminalEventsFor(events, row);
  const completed = currentTerminalEvent(events, row);
  const failed = terminal.filter((event) => event.toStatus === "failed"
    && normalizeRecord(event.payload).transitionVersion !== undefined
    && Number(normalizeRecord(event.payload).transitionVersion) < row.statusTransitionVersion);
  return completed !== undefined && terminal.length === 2 && failed.length === 1
    && failed[0]!.createdAt <= completed.createdAt;
}

function cloneAsSuccessful(rows: Step[], successfulStepIds: ReadonlySet<string>): Step[] {
  return rows.map((row) => successfulStepIds.has(row.stepId)
    ? { ...row, status: "completed", dispatchReadyAt: row.dispatchReadyAt ?? new Date(0) }
    : row);
}

function selectReleasableRows(input: {
  steps: Parameters<typeof orderedGraph>[0];
  rows: Step[];
  upstream: Step;
  events: Event[];
}): { selected: Step[]; proofMissing: boolean } {
  const ordered = orderedGraph(input.steps, input.rows);
  if (!ordered) return { selected: [], proofMissing: true };
  const byStep = new Map(input.rows.map((row) => [row.stepId, row]));
  const successful = new Set([input.upstream.stepId]);
  const selected: Step[] = [];
  let proofMissing = false;
  for (const step of ordered) {
    if (step.id === input.upstream.stepId) continue;
    const row = byStep.get(step.id);
    if (!row || row.status !== "skipped" || normalizeRecord(row.metadata).controlFlowSkipped !== true) continue;
    const hypothetical = cloneAsSuccessful(input.rows, successful);
    const facts = buildPredFactsMap(input.steps, buildStepRunMap(hypothetical), new Map(), true, new Map());
    if (!classifyStepActivation(step, facts).runnable) continue;
    if (!hasNeverExecutedControlFlowSkipLineage(input.events, row)) {
      proofMissing = true;
      continue;
    }
    selected.push(row);
    successful.add(step.id);
  }
  return { selected, proofMissing };
}

async function replayedAuthority(db: Db, input: SkippedDownstreamResumeInput) {
  const [authority] = await db.select().from(workflowRecoveryAuthorities).where(and(
    eq(workflowRecoveryAuthorities.companyId, input.companyId),
    eq(workflowRecoveryAuthorities.workflowRunId, input.runId),
    eq(workflowRecoveryAuthorities.recoveryKind, RECOVERY_KIND),
    eq(workflowRecoveryAuthorities.requestReference, input.requestReference),
    eq(workflowRecoveryAuthorities.targetAuthorityVersion, input.expectedAuthorityVersion),
  )).limit(1);
  return authority ?? null;
}

/** Preflight the whole affected chain under the mission/run/step locks, then consume terminal authority once. */
export async function resumeSkippedDownstream(
  db: Db,
  input: SkippedDownstreamResumeInput,
): Promise<SkippedDownstreamResumeResult> {
  try {
    return await db.transaction(async (tx): Promise<SkippedDownstreamResumeResult> => {
      const t = tx as unknown as Db;
      const run = await lockUnreplacedRun(t, input.runId, input.companyId);
      if (!run || run.missionId !== input.missionId) return refused("target_not_found");
      const replay = await replayedAuthority(t, input);
      if (replay) return { kind: "already_consumed", authority: replay };
      if (run.status !== "failed") return refused(run.status === "cancelled" ? "cancelled_run" : "run_not_failed");
      if (run.dispatchAuthorityVersion !== input.expectedAuthorityVersion) return refused("stale_authority_version");
      const [mission] = await t.select({ status: missions.status, ownerAgentId: missions.ownerAgentId })
        .from(missions).where(and(eq(missions.id, input.missionId), eq(missions.companyId, input.companyId))).limit(1);
      if (!mission || mission.status !== "active") return refused("mission_not_active");
      if (mission.ownerAgentId !== input.ownerAgentId) return refused("not_mission_owner");
      if (input.validateIntent && !(await input.validateIntent(t))) return refused("owner_execution_stale");
      const [decision] = await t.select().from(workflowTerminalDecisions).where(and(
        eq(workflowTerminalDecisions.companyId, input.companyId),
        eq(workflowTerminalDecisions.workflowRunId, run.id),
        eq(workflowTerminalDecisions.id, input.terminalDecisionId),
      )).limit(1);
      if (!decision) return refused("missing_decision");
      if (decision.decidedAuthorityVersion !== input.expectedAuthorityVersion) return refused("stale_decision");
      if (decision.decision !== "failed") return refused("decision_not_failed");
      if (decision.policyCause !== "outcome_convergence") return refused(
        decision.policyCause === "budget_hard_stop" || decision.policyCause === "recovery_deadline_hard"
          ? "hard_stop_veto" : "unsupported_policy_cause");
      const rows = await t.select().from(workflowStepRuns)
        .where(eq(workflowStepRuns.workflowRunId, run.id))
        .orderBy(workflowStepRuns.stepId, workflowStepRuns.id).for("update");
      const upstream = rows.find((row) => row.id === input.upstreamStepRunId);
      if (!upstream) return refused("target_not_found");
      if (upstream.status !== "completed") return refused("upstream_not_completed");
      if (upstream.executionGeneration !== input.expectedExecutionGeneration) return refused("stale_generation");
      if (upstream.lastDispatchRequestId !== input.expectedDispatchRequestId) return refused("stale_dispatch");
      if (await replacementExecutionInFlight(t, input.companyId, run.id, rows)) return refused("execution_in_flight");
      if (await replacementBudgetBlocked(t, input.companyId, input.ownerAgentId)) return refused("budget_blocked");
      let definition;
      try {
        definition = await loadExecutionDefinition(t, run.id, { requireHistorical: true });
      } catch { return refused("definition_unavailable"); }
      if (definition.executionMode !== "static_dag") return refused("definition_unavailable");
      const events = await t.select().from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, input.companyId),
        eq(workflowTransitionEvents.workflowRunId, run.id),
      ));
      if (!provesLateUpstreamSuccess(events, upstream)) return refused("late_upstream_success_unproven");
      const { selected, proofMissing } = selectReleasableRows({
        steps: definition.steps, rows, upstream, events,
      });
      if (proofMissing) return refused("never_executed_proof_missing");
      if (selected.length === 0) return refused("no_releasable_downstream");
      const recovery = await recoverTerminalRun(t, {
        runId: run.id, companyId: input.companyId,
        expectedAuthorityVersion: input.expectedAuthorityVersion,
        expectedDecision: "failed", recoveryKind: RECOVERY_KIND,
        requestReference: input.requestReference, requestedBy: input.requestedBy, now: input.now,
      });
      if (recovery.kind === "already_consumed") return { kind: "already_consumed", authority: recovery.authority };
      if (recovery.kind !== "recovered") return refused(recovery.kind);
      const currentRows = await t.select().from(workflowStepRuns)
        .where(eq(workflowStepRuns.workflowRunId, run.id))
        .orderBy(workflowStepRuns.stepId, workflowStepRuns.id).for("update");
      const upstreamNow = currentRows.find((row) => row.id === upstream.id);
      if (!upstreamNow || upstreamNow.status !== "completed"
        || upstreamNow.executionGeneration !== upstream.executionGeneration + 1
        || upstreamNow.statusTransitionVersion !== upstream.statusTransitionVersion
        || upstreamNow.lastDispatchRequestId !== upstream.lastDispatchRequestId) {
        throw new Error("skipped_downstream_upstream_proof_lost");
      }
      const revivedStepRunIds: string[] = [];
      const observedRun = { id: run.id, companyId: run.companyId, missionId: run.missionId, status: "running" };
      for (const expected of selected) {
        const row = currentRows.find((candidate) => candidate.id === expected.id);
        if (!row || row.status !== "skipped"
          || row.executionGeneration !== expected.executionGeneration + 1
          || row.statusTransitionVersion !== expected.statusTransitionVersion
          || normalizeRecord(row.metadata).controlFlowSkipped !== true) {
          throw new Error("skipped_downstream_revival_proof_lost");
        }
        const nextMetadata = { ...row.metadata, controlFlowSkipped: false };
        const result = await reviveConditionalSkip(t, {
          observedRun, target: row, nextMetadata,
          observedPredecessors: currentRows.filter((candidate) => candidate.id !== row.id),
          invalidateGeneration: false,
        });
        if (result.kind !== "settled") throw new Error("skipped_downstream_revival_cas_lost");
        row.status = "pending";
        row.startedAt = null;
        row.completedAt = null;
        row.dispatchReadyAt = null;
        row.evidenceReadyAt = null;
        row.dispatchOwnerWakeupRequestId = null;
        row.dispatchOwnerHeartbeatRunId = null;
        row.statusTransitionVersion = result.statusTransitionVersion;
        row.metadata = nextMetadata;
        revivedStepRunIds.push(row.id);
      }
      await t.insert(workflowTransitionEvents).values({
        companyId: input.companyId, missionId: input.missionId, workflowRunId: run.id,
        workflowStepRunId: upstream.id, eventType: AUDIT_EVENT, layer: "mission_owner_recovery",
        decision: "resume_skipped_downstream", reason: input.requestedBy,
        reasonCode: "resume_skipped_downstream",
        idempotencyKey: `owner-resume-skipped-downstream:${input.requestReference}`,
        payload: {
          schemaVersion: 1,
          upstreamStepRunId: upstream.id,
          terminalDecisionId: input.terminalDecisionId,
          revivedStepRunIds,
          producerRetryBudgetConsumed: false,
          producerReworkBudgetConsumed: false,
          noProducerRetryBudgetReason: NO_PRODUCER_RETRY_REASON,
        },
      }).onConflictDoNothing();
      const [resumedRun] = await t.select().from(workflowRuns).where(eq(workflowRuns.id, run.id)).limit(1);
      if (!resumedRun) throw new Error("skipped_downstream_resume_run_lost");
      return { kind: "resumed", authority: recovery.authority, run: resumedRun, revivedStepRunIds };
    });
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) {
      if (error.message.includes("replaced")) return refused("replaced_run");
      if (error.message.includes("cancelled")) return refused("cancelled_run");
      return refused("run_scope_conflict");
    }
    throw error;
  }
}
