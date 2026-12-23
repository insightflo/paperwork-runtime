// server/src/services/workflow/source-issue-cap-override.ts
//
// [파일 목적] Mission Owner(Oversight) 가 QA rework cap(maxIterations) 을 넘어 producer 를 1회 retry 하는
//   cap-override 의 fresh apply 경로. authority/dispatch/snapshot sibling module 을 단방향 import 하고,
//   recovery coordinator 는 crash-window audit 만 dispatch 로 연결한다(runtime cycle 없음).
// [계약]
//   - authority = exact structured mission-owner decision event ID (validated fail-closed).
//   - one-shot = decision event id. hash marker(qa-cap-key:<32-hex>) 는 company/run/producer/qa/generation bind.
//   - current official QA request_changes verdict 만 증거. producer iteration+1, cleaned metadata, run revive,
//     issue reopen + authority validation + audit + native queue acceptance share one transaction.
//     No forward-only commit or pre-commit heartbeat launch; refusal rolls back every related write.
import { createHash } from "node:crypto";
import { lockCapRecovery } from "./cap-recovery-safety.js";
import { and, desc, eq, inArray, isNotNull, isNull, type SQL } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { agentWakeupRequests, heartbeatRuns, issues, missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import { wakeExistingWorkflowStepIssue, type WorkflowStep } from "./dag-engine.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { resolveEdges } from "./control-flow/edge-condition.js";
import { buildWorkflowReworkContract, type WorkflowReworkContract } from "./control-flow/rework-contract.js";
import { loadProducerDependencyArtifacts, loadProducerOwnReworkContext } from "./control-flow/rework-producer-context.js";
import { loadWorkflowApiFeedback, loadWorkflowApiFindings } from "./validation-verdict-ledger.js";
import type { SourceIssueNativeResumeOutcome } from "./source-issue-native-resume.js";
import { validateOwnerDecisionComment } from "./source-issue-cap-override-authority.js";
import { acceptCapOverrideInTransaction } from "./source-issue-cap-override-dispatch.js";
import { buildCapOverridePriorSnapshot } from "./source-issue-cap-override-snapshot.js";

type StepRunRow = typeof workflowStepRuns.$inferSelect;

const MARKER_PATTERN = /(?:^|\s)qa-cap-key:([a-f0-9]{32})(?=\s|$)/g;
const REOPENABLE_ISSUE_STATUSES = ["blocked", "todo", "backlog", "done"];
const PRODUCER_CLEAR_KEYS = ["toolInvocation", "toolResult", "toolQueue", "cacheHit", "concurrencyBlocked", "controlFlowSkipped", "retentionDeleted", "workflowReworkContract", "semanticQaVerdict", "structuralGateVerdict", "structuralGateProducerToken"] as const;

export interface CapOverrideOwnerAction {
  ownerActionIssueId: string;
  missionId: string;
  // Legacy wire name; the value is the structured mission-owner decision event ID.
  decisionCommentId: string;
}

export function buildQaCapKey(input: { companyId: string; workflowRunId: string; producerStepId: string; qaStepId: string; producerIteration: number; producerCompletedAt: Date }): string {
  return createHash("sha256").update(JSON.stringify([input.companyId, input.workflowRunId, input.producerStepId, input.qaStepId, input.producerIteration, input.producerCompletedAt.toISOString()])).digest("hex").slice(0, 32);
}
function readQaCapKeys(description: string | null): Set<string> {
  return description ? new Set(Array.from(description.matchAll(MARKER_PATTERN), (m) => m[1]!)) : new Set();
}
function cleanProducerMetadata(raw: unknown): Record<string, unknown> {
  const meta = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
  for (const key of PRODUCER_CLEAR_KEYS) delete meta[key];
  return meta;
}
function cas<T>(col: T, value: unknown): SQL {
  return value === null || value === undefined ? isNull(col as never) : eq(col as never, value as never);
}

// current official request_changes 증거 for ONE exact QA step run.
async function findCurrentRequestChangesEvidence(db: Db, companyId: string, qaRun: StepRunRow, producerCompletedAt: Date | null): Promise<{ workflowStepRunId: string; heartbeatRunId: string; observedAt: Date } | null> {
  if (!qaRun.issueId) return null;
  const [row] = await db.select({ verdict: workflowTransitionEvents.verdict, createdAt: workflowTransitionEvents.createdAt, workflowStepRunId: workflowTransitionEvents.workflowStepRunId, heartbeatRunId: workflowTransitionEvents.heartbeatRunId })
    .from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.issueId, qaRun.issueId), eq(workflowTransitionEvents.eventType, "workflow_validation_verdict"), eq(workflowTransitionEvents.reason, "workflow_api"), isNotNull(workflowTransitionEvents.heartbeatRunId)))
    .orderBy(desc(workflowTransitionEvents.createdAt), desc(workflowTransitionEvents.id)).limit(1);
  if (!row || row.verdict !== "request_changes") return null;
  if (!row.workflowStepRunId || row.workflowStepRunId !== qaRun.id) return null;
  if (!producerCompletedAt || !row.createdAt || row.createdAt.getTime() < producerCompletedAt.getTime()) return null;
  if (!row.heartbeatRunId) return null;
  const [latest] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .innerJoin(agentWakeupRequests, eq(heartbeatRuns.wakeupRequestId, agentWakeupRequests.id))
    .where(and(eq(heartbeatRuns.issueId, qaRun.issueId), eq(agentWakeupRequests.workflowStepRunId, qaRun.id)))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  if (latest?.id !== row.heartbeatRunId) return null;
  return { workflowStepRunId: row.workflowStepRunId, heartbeatRunId: row.heartbeatRunId, observedAt: row.createdAt };
}

const report = (reason: SourceIssueNativeResumeOutcome, runId: string | null, srId: string | null, stepId: string | null): SourceIssueNativeResumeOutcome => reason;

/**
 * [rework findings delivery S2] over-cap retry 재작업 계약 — 검증된 현 공식 request_changes 판정에서
 *   만든다(일반 재작업과 동일한 ledger loader/컨텍스트 로더 재사용, 새 권위 없음). currentIteration 는
 *   fromIteration 를 유지하고 iterationLabel 만 진실한 over-cap 표시로 덮는쓴다(plain "N/M" 금지).
 */
async function buildOwnerCapOverrideReworkContract(db: Db, input: {
  companyId: string;
  run: typeof workflowRuns.$inferSelect;
  producerStep: WorkflowStep;
  producerIssueId: string;
  qaStepId: string;
  qaRun: StepRunRow;
  fromIteration: number;
  cap: number;
}): Promise<WorkflowReworkContract> {
  const qaIssueId = input.qaRun.issueId ?? null;
  const qaFeedback = qaIssueId ? {
    qaStepId: input.qaStepId,
    qaIssueId,
    feedback: await loadWorkflowApiFeedback({ db, companyId: input.companyId, issueId: qaIssueId, workflowRunId: input.run.id, workflowStepRunId: input.qaRun.id }),
    findings: await loadWorkflowApiFindings({ db, companyId: input.companyId, issueId: qaIssueId, workflowRunId: input.run.id, workflowStepRunId: input.qaRun.id }),
  } : { qaStepId: input.qaStepId, qaIssueId: null, feedback: null, findings: null };
  const stepRunMap = new Map((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, input.run.id))).map((row) => [row.stepId, row]));
  const dependencyArtifacts = await loadProducerDependencyArtifacts({ db, companyId: input.companyId, stepRunMap, producerStep: input.producerStep });
  const producerOwnContext = await loadProducerOwnReworkContext({ db, companyId: input.companyId, missionId: input.run.missionId ?? null, workflowRunId: input.run.id, producerStepId: input.producerStep.id, producerIssueId: input.producerIssueId });
  return {
    ...buildWorkflowReworkContract({ producerStepId: input.producerStep.id, qaFeedbacks: [qaFeedback],
      currentIteration: input.fromIteration, maxIterations: input.cap, dependencyArtifacts,
      producerIssueInstruction: producerOwnContext.instruction,
      producerWorkProducts: producerOwnContext.workProducts }),
    iterationLabel: `owner-retry ${input.fromIteration + 1}/${input.cap}`,
  };
}

export async function applyOwnerCapOverrideRetry(db: Db, input: { companyId: string; issueId: string; allowBlockedIssue?: boolean; ownerAction: CapOverrideOwnerAction; wakeFn?: typeof wakeExistingWorkflowStepIssue }): Promise<SourceIssueNativeResumeOutcome> {
  const { companyId, issueId } = input;
  const noMarker = (runId: string | null, srId: string | null, stepId: string | null) => report({ kind: "report_only", reason: "cap_override_no_marker", workflowRunId: runId, workflowStepRunId: srId, stepId }, runId, srId, stepId);

  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.issueId, issueId)).orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt)).limit(1);
  if (!stepRun) return report({ kind: "report_only", reason: "cap_override_no_back_edge", workflowRunId: null, workflowStepRunId: null, stepId: null }, null, null, null);
  const [run] = await db.select().from(workflowRuns).where(and(eq(workflowRuns.id, stepRun.workflowRunId), eq(workflowRuns.companyId, companyId))).limit(1);
  if (!run || run.status !== "failed") return report({ kind: "report_only", reason: "cap_override_under_cap", workflowRunId: stepRun.workflowRunId, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, stepRun.workflowRunId, stepRun.id, stepRun.stepId);
  if (stepRun.status !== "completed") return report({ kind: "report_only", reason: "cap_override_under_cap", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);
  const [definition] = await db.select().from(workflowDefinitions).where(and(eq(workflowDefinitions.id, run.workflowId), eq(workflowDefinitions.companyId, companyId))).limit(1);
  // [task5a2b] producer 그래프는 frozen snapshot 에서만 읽는다(실시간 편집이 cap/backedge 권한을 못 바꾼다).
  //   corrupt/missing snapshot 은 422 로 전파 — source state/CAS/audit mutation 전 단계.
  const steps: WorkflowStep[] = definition ? (await loadExecutionDefinition(db, run.id, { requireHistorical: false })).steps : [];
  const producerStep = steps.find((s) => s.id === stepRun.stepId) ?? null;
  if (!producerStep || !definition) return report({ kind: "report_only", reason: "cap_override_no_back_edge", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);

  const [sourceIssue] = await db.select({ companyId: issues.companyId, missionId: issues.missionId, identifier: issues.identifier, status: issues.status, completedAt: issues.completedAt, updatedAt: issues.updatedAt }).from(issues).where(eq(issues.id, issueId)).limit(1);
  if (!sourceIssue || sourceIssue.companyId !== companyId || !sourceIssue.missionId || sourceIssue.missionId !== input.ownerAction.missionId || run.missionId !== input.ownerAction.missionId) return report({ kind: "report_only", reason: "cap_override_wrong_scope", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);
  const [mission] = await db.select({ ownerAgentId: missions.ownerAgentId }).from(missions).where(and(eq(missions.id, input.ownerAction.missionId), eq(missions.companyId, companyId))).limit(1);
  const [ownerActionIssue] = await db.select({ id: issues.id, missionId: issues.missionId, originKind: issues.originKind, assigneeAgentId: issues.assigneeAgentId, description: issues.description }).from(issues).where(and(eq(issues.id, input.ownerAction.ownerActionIssueId), eq(issues.companyId, companyId))).limit(1);
  if (!mission || !ownerActionIssue || ownerActionIssue.missionId !== input.ownerAction.missionId || ownerActionIssue.originKind !== "mission_main_executor_unblock" || ownerActionIssue.assigneeAgentId !== mission.ownerAgentId) return report({ kind: "report_only", reason: "cap_override_wrong_scope", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);

  const decision = await validateOwnerDecisionComment(db, companyId, { decisionCommentId: input.ownerAction.decisionCommentId, ownerActionIssueId: input.ownerAction.ownerActionIssueId, missionOwnerAgentId: mission.ownerAgentId, producerCompletedAt: stepRun.completedAt, producerIssueId: issueId, producerIdentifier: sourceIssue.identifier });
  if (!decision) return noMarker(run.id, stepRun.id, stepRun.stepId);

  const backEdges = resolveEdges(producerStep).filter((e) => e.isBackEdge === true && typeof e.maxIterations === "number" && e.maxIterations >= 1);
  if (backEdges.length === 0 || !stepRun.completedAt) return report({ kind: "report_only", reason: "cap_override_no_back_edge", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);
  const fromIteration = stepRun.iterationIndex ?? 0;
  const capKeys = readQaCapKeys(ownerActionIssue.description);
  const matchedEdges = backEdges.filter((edge) => capKeys.has(buildQaCapKey({ companyId, workflowRunId: run.id, producerStepId: producerStep.id, qaStepId: edge.stepId, producerIteration: fromIteration, producerCompletedAt: stepRun.completedAt! })));
  if (matchedEdges.length !== 1) return noMarker(run.id, stepRun.id, stepRun.stepId);
  const qaEdge = matchedEdges[0]!;
  const qaStepId = qaEdge.stepId;
  const cap = qaEdge.maxIterations!;
  if (fromIteration < cap) return report({ kind: "report_only", reason: "cap_override_under_cap", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);

  const auditKey = `cap-override:${decision.eventId}`;
  const wakeKey = `cap-override-wake:${decision.eventId}`;
  const [qaRun] = await db.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, run.id), eq(workflowStepRuns.stepId, qaStepId))).limit(1);
  if (!qaRun) return report({ kind: "report_only", reason: "cap_override_no_current_request_changes", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);
  const evidence = await findCurrentRequestChangesEvidence(db, companyId, qaRun, stepRun.completedAt);
  if (!evidence) return report({ kind: "report_only", reason: "cap_override_no_current_request_changes", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);

  // [rework findings delivery S2] the retried producer must get a rework contract built from the
  //   CURRENT official request_changes verdict that was just validated (evidence/qaRun), findings
  //   included — read via the same ledger loaders the normal rework path uses (no new source of
  //   truth; comments/owner prose are never parsed). The producer instruction, own work products
  //   and dependency artifacts are filled like a normal rework. currentIteration stays fromIteration;
  //   only the label is overridden with a truthful over-cap marker (never the plain "N/M").
  const reworkContract = await buildOwnerCapOverrideReworkContract(db, {
    companyId, run, producerStep, producerIssueId: issueId, qaStepId, qaRun, fromIteration, cap,
  });
  const cleanedMeta = cleanProducerMetadata(stepRun.metadata);
  // The stale contract from an earlier round never survives: CLEAR_KEYS removed it above and this
  //   replacement is the only contract the retried run can see (metadata CAS writes it atomically).
  cleanedMeta.workflowReworkContract = reworkContract;
  const forwardAppliedAt = new Date();
  const priorSnapshot = buildCapOverridePriorSnapshot({
    run,
    stepRun,
    issue: {
      id: issueId,
      status: sourceIssue.status,
      completedAt: sourceIssue.completedAt,
      updatedAt: sourceIssue.updatedAt,
    },
  });
  const basePayload = {
    kind: "owner_cap_override_retry" as const,
    ownerActionIssueId: input.ownerAction.ownerActionIssueId,
    decisionCommentId: decision.eventId,
    decisionCommentCreatedAt: decision.createdAt.toISOString(),
    wakeIdempotencyKey: wakeKey,
    missionId: input.ownerAction.missionId,
    missionOwnerAgentId: mission.ownerAgentId,
    workflowRunId: run.id,
    workflowDefinitionId: definition.id,
    producerIssueId: issueId,
    producerStepId: producerStep.id,
    producerStepRunId: stepRun.id,
    qaStepId,
    qaStepRunId: qaRun.id,
    qaIssueId: qaRun.issueId ?? null,
    fromIteration,
    toIteration: fromIteration + 1,
    cap,
    generation: fromIteration,
    producerCleanedMetadata: cleanedMeta,
    dispatchEpoch: 0,
    verdictWorkflowStepRunId: evidence.workflowStepRunId,
    verdictHeartbeatRunId: evidence.heartbeatRunId,
    producerCompletedAt: stepRun.completedAt?.toISOString() ?? null,
    forwardedIssueUpdatedAt: forwardAppliedAt.toISOString(),
    priorSnapshot,
  };
  try {
    return await db.transaction(async (tx) => {
      await lockCapRecovery(tx as unknown as Db, companyId, run.id);
      const s = workflowStepRuns;
      const prodRes = await tx.update(s).set({ status: "pending", iterationIndex: fromIteration + 1, startedAt: null, completedAt: null, lastDispatchAttemptAt: null, lastDispatchAcceptedAt: null, lastDispatchErrorAt: null, lastDispatchErrorSummary: null, lastDispatchRequestId: null, metadata: cleanedMeta })
        .where(and(eq(s.id, stepRun.id), eq(s.status, "completed"), eq(s.iterationIndex, fromIteration), cas(s.startedAt, stepRun.startedAt), cas(s.completedAt, stepRun.completedAt), cas(s.lastDispatchAttemptAt, stepRun.lastDispatchAttemptAt), cas(s.lastDispatchAcceptedAt, stepRun.lastDispatchAcceptedAt), cas(s.lastDispatchErrorAt, stepRun.lastDispatchErrorAt), cas(s.lastDispatchErrorSummary, stepRun.lastDispatchErrorSummary), cas(s.lastDispatchRequestId, stepRun.lastDispatchRequestId), eq(s.metadata, stepRun.metadata))).returning({ id: s.id });
      if (prodRes.length === 0) throw new Error("cap-override-cas-lost-producer");
      const r = workflowRuns;
      const runRes = await tx.update(r).set({ status: "running", completedAt: null }).where(and(eq(r.id, run.id), eq(r.companyId, companyId), eq(r.status, "failed"), cas(r.startedAt, run.startedAt), cas(r.completedAt, run.completedAt))).returning({ id: r.id });
      if (runRes.length === 0) throw new Error("cap-override-cas-lost-run");
      const issueRes = await tx.update(issues).set({ status: "todo", completedAt: null, updatedAt: forwardAppliedAt }).where(and(eq(issues.id, issueId), eq(issues.companyId, companyId), eq(issues.status, sourceIssue.status), cas(issues.completedAt, sourceIssue.completedAt), cas(issues.updatedAt, sourceIssue.updatedAt), inArray(issues.status, REOPENABLE_ISSUE_STATUSES))).returning({ id: issues.id });
      if (issueRes.length === 0) throw new Error("cap-override-cas-lost-issue");
      const inserted = await tx.insert(workflowTransitionEvents).values({ companyId, missionId: run.missionId ?? null, workflowRunId: run.id, workflowStepRunId: stepRun.id, issueId: stepRun.issueId ?? null, heartbeatRunId: evidence.heartbeatRunId, eventType: "owner_cap_override_retry", layer: "workflow_validation", fromStatus: "failed", toStatus: "running", decision: "retry_source_issue", verdict: "request_changes", reason: "workflow_api", reasonCode: "owner_cap_override", correlationId: input.ownerAction.ownerActionIssueId, idempotencyKey: auditKey, payload: { ...basePayload, status: "pending" } }).onConflictDoNothing().returning({ id: workflowTransitionEvents.id });
      if (inserted.length === 0) throw new Error("cap-override-audit-conflict-duplicate");
      const accepted = await acceptCapOverrideInTransaction(tx as unknown as Db, {
        companyId, auditId: inserted[0]!.id, auditIdempotencyKey: auditKey,
        payload: { ...basePayload, status: "pending" }, wakeKey, wakeFn: input.wakeFn,
        allowBlockedIssue: input.allowBlockedIssue ?? true,
      });
      if (accepted.kind !== "cap_override_applied" && accepted.kind !== "cap_override_already_applied") {
        throw new Error("cap-override-queue-refused");
      }
      const runStartedAtRes = await tx.update(r).set({ startedAt: forwardAppliedAt }).where(and(eq(r.id, run.id), eq(r.companyId, companyId), eq(r.status, "running"), cas(r.startedAt, run.startedAt), isNull(r.completedAt))).returning({ id: r.id });
      if (runStartedAtRes.length === 0) throw new Error("cap-override-cas-lost-run-started-at");
      return accepted;
    });
  } catch {
    return report({ kind: "report_only", reason: "cap_override_queue_rolled_back", workflowRunId: run.id, workflowStepRunId: stepRun.id, stepId: stepRun.stepId }, run.id, stepRun.id, stepRun.stepId);
  }
}
