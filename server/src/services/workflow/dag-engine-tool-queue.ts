/**
 * Workflow tool-step queue orchestration extracted from dag-engine.ts.
 * Owns orphaned-claim reconciliation, queued dispatch, and tool-result settlement.
 */

import { isDeepStrictEqual as same } from "node:util";
import { and, asc, eq, inArray, is, isNotNull, isNull, or, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import {
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperclipai/db";
import { readFrozenArtifactAttempt } from "./artifact-contract-runtime.js";
import { isIssueLessToolStep } from "./issue-less-tool-shape.js";
import { getSingleToolStepName } from "./dag-tool-step-name.js";
import { buildStepRunMap } from "./dag-step-observation.js";
import { normalizeRecord, getMetadataRecord, readMetadataString } from "./dag-metadata-helpers.js";
import { buildPredFactsMap } from "./dag-readiness-facts.js";
import type { WorkflowExecutionResult } from "./types.js";
import { ownerPlanExecutionIntentCurrent } from "../missions/mission-owner-execution-state.js";
import { acceptWorkflowToolResult } from "./workflow-tool-result-acceptance.js";
import type { OriginalWorkflowAuthority } from "../plugin-tool-execution-receipt.js";
import { validRequest } from "../plugin-tool-receipt-envelope.js";
import type { RetainedWorkflowUnsentReleaseResult } from "./retained-tool-unsent-release.js";
import {
  captureWorkflowToolStepOriginalAuthority,
  reconcileOrphanedWorkflowToolStepClaims as reconcileOrphanedToolClaims,
  type OrphanedWorkflowToolClaim,
  type OrphanedWorkflowToolClaimWork,
} from "./tool-claim-orphan-reconciliation.js";
import { logger } from "../../middleware/logger.js";
import { classifyStepActivation } from "./control-flow/edge-condition.js";
import { resolveMissionWorkProductPaths } from "../work-products/output-paths.js";
import { stripShellEscapeResidue } from "./tool-step-args.js";
import { resolveWorkflowToolStepArgsViaWorkflowCore } from "./tool-step-args-workflow-core.js";
import { activateStepsWithNodeFallback } from "./workflow-core-client-s5.js";
import { STEP_MACHINE_CHECKS_TOOL, evaluateStepMachineChecks, renderMachineCheckFailure } from "./step-machine-checks.js";
import { isRetryDelayBlockingDispatch } from "./retry-launch-dispatch.js";
import { type PersistedWorkflowStep } from "./execution-steps.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { projectExecutionDefinition } from "./execution-definition-view.js";
import { loadWorkflowExecutionContext } from "./workflow-execution-context.js";
import { withResumeSerialization, type ResumeMutationTransaction } from "./resume/serialization.js";
import { buildWorkflowStepRunMetadata } from "./workflow-step-run-maintenance.js";
import {
  type WorkflowToolCorrection,
  isQaCorrectionToolStep,
  readWorkflowToolCorrection,
  hasWorkflowToolCorrectionInvocation,
  withWorkflowToolCorrection,
} from "./workflow-tool-correction.js";
import { workflowToolStepExecutor } from "./workflow-tool-executor-registry.js";
import { failToolStepRunWithDispatchError, startIssueLessToolStepRun } from "./workflow-tool-start.js";
import { releaseDeferredWorkflowToolClaim, DeferredWorkflowToolClaimScopeError } from "./workflow-tool-deferred-claim.js";
import { getDynamicLaunchStepIds, getWorkflowExecutionResultSnapshot, syncWorkflowRunState } from "./workflow-run-sync-core.js";
import type {
  WorkflowToolStepExecutionRequest,
  WorkflowToolStepQueueDispatchResult,
} from "./dag-engine-types.js";

/** [machine-check gates] Any residual renderable workflow token ({$steps.<id>.<field>},
 * {$runMetadata.<key>}, {$runDate} …) inside a machineCheck path means the token was
 * not resolved at queue time — the check must fail, never execute on a literal token. */
const UNRESOLVED_WORKFLOW_TOKEN_RE = /\{\$(?:steps\.[^}]+|runMetadata\.[A-Za-z0-9_]+|runDate|date|workflowRunId|runMonth)\}/u;


function validRetainedUnsentRelease(value: unknown, request: WorkflowToolStepExecutionRequest, authority: OriginalWorkflowAuthority): value is RetainedWorkflowUnsentReleaseResult {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("kind" in value) ||
      !("receiptId" in value) || !("workflow" in value)) return false;
  const kind = value.kind;
  if (kind !== "released" && kind !== "held") return false;
  const keys = Object.keys(value).sort().join(",");
  if (keys !== (kind === "released" ? "kind,receiptId,workflow" : "kind,reason,receiptId,workflow") ||
      (kind === "held" && (!("reason" in value) || typeof value.reason !== "string" || !value.reason.trim())) ||
      !same(request.originalAuthority, authority) || authority.workflowRunId !== request.workflowRunId ||
      authority.stepRunId !== request.stepRunId || authority.stepId !== request.stepId || authority.requestId !== request.requestId) return false;
  const probe = { kind: "paperclip.retained-tool-request", version: 1, receiptId: value.receiptId, consumer: "workflow",
    companyId: request.companyId, tool: request.toolName, parameters: request.args ?? {},
    identity: { runId: request.workflowRunId, idempotencyKey: request.requestId }, workflow: value.workflow };
  return validRequest(probe) && !!probe.workflow &&
    same(retainedWorkflowAuthorityBase(probe.workflow), retainedWorkflowAuthorityBase(authority));
}

function retainedWorkflowAuthorityBase(value: OriginalWorkflowAuthority) {
  const base = { ...value };
  delete base.specialized;
  return base;
}


/** Narrow discovery only; a matching event still needs issuance, currentness and byte proof. */
function workflowToolQueueCandidate() {
  return or(isNull(workflowStepRuns.issueId), sql`exists (
    select 1 from ${workflowTransitionEvents}
    where ${workflowTransitionEvents.companyId} = ${workflowRuns.companyId}
      and ${workflowTransitionEvents.workflowRunId} = ${workflowRuns.id}
      and ${workflowTransitionEvents.workflowStepRunId} = ${workflowStepRuns.id}
      and ${workflowTransitionEvents.issueId} = ${workflowStepRuns.issueId}
      and ${workflowTransitionEvents.eventType} = 'qa_correction_followup_requested'
  )`);
}













// Reap orphaned running claims after timeout + grace through the existing failure/sync path.
// Process-local executors/timers disappear on restart; queued, unclaimed rows are not orphans.
const DEFAULT_ORPHANED_TOOL_CLAIM_TIMEOUT_MS = 10 * 60_000;

async function resolveWorkflowToolStepClaimTimeoutMs(
  db: Db,
  companyId: string,
  toolName: string,
): Promise<number> {
  let rows = await db
    .select({ adapterConfig: toolDefinitions.adapterConfig })
    .from(toolDefinitions)
    .where(and(
      eq(toolDefinitions.companyId, companyId),
      eq(toolDefinitions.name, toolName),
    ))
    .limit(1);
  if (rows.length === 0) {
    rows = await db
      .select({ adapterConfig: toolDefinitions.adapterConfig })
      .from(toolDefinitions)
      .where(eq(toolDefinitions.name, toolName))
      .limit(1);
  }
  const timeoutMs = rows[0]?.adapterConfig?.timeoutMs;
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_ORPHANED_TOOL_CLAIM_TIMEOUT_MS;
}

export async function reconcileOrphanedWorkflowToolStepClaims(
  db: Db,
  options: { limit?: number; now?: Date } = {},
): Promise<{ orphanedCount: number; skippedCount: number }> {
  return reconcileOrphanedToolClaims(db, options, {
    prepare: async (candidate: OrphanedWorkflowToolClaim): Promise<OrphanedWorkflowToolClaimWork | null> => {
      const steps = (await loadExecutionDefinition(db, candidate.run.id, { requireHistorical: false })).steps;
      const step = steps.find((entry) => entry.id === candidate.stepRun.stepId);
      if (!step || (!isIssueLessToolStep(step)
        && !(candidate.stepRun.issueId && isQaCorrectionToolStep(step)))) return null;
      const correction = candidate.stepRun.issueId
        ? await readWorkflowToolCorrection(db, candidate.run, candidate.stepRun, step) : null;
      if (candidate.stepRun.issueId && (!correction
        || !hasWorkflowToolCorrectionInvocation(candidate.stepRun, correction))) return null;
      const invocation = getMetadataRecord(candidate.stepRun.metadata, "toolInvocation");
      const requestId = readMetadataString(invocation.requestId)
        ?? readMetadataString(candidate.stepRun.lastDispatchRequestId);
      const toolName = readMetadataString(invocation.toolName) ?? getSingleToolStepName(step);
      if (!requestId || requestId !== candidate.stepRun.lastDispatchRequestId || !toolName) return null;
      const timeoutMs = await resolveWorkflowToolStepClaimTimeoutMs(db, candidate.run.companyId, toolName);
      return {
        step, requestId, toolName, timeoutMs,
        args: Object.prototype.hasOwnProperty.call(invocation, "args") ? invocation.args : null,
        ...(correction ? { correction } : {}),
      };
    },
    fail: async ({ db: writer, run, stepRun, work, now, error }) => {
      await failToolStepRunWithDispatchError({ db: writer, step: work.step, stepRun, now,
        requestId: work.requestId, toolName: work.toolName, args: work.args, error,
        provenance: { run, source: "workflow_tool_queue" } });
    },
    sync: async (runId) => { await syncWorkflowRunState(db, runId, "workflow_tool_queue"); },
    withCorrectionAuthority: async (candidate, work, write) => {
      if (!work.correction) return null;
      return await withWorkflowToolCorrection({ db, run: candidate.run, stepRun: candidate.stepRun,
        step: work.step, correction: work.correction as WorkflowToolCorrection }, async (writer) => {
        const [currentRun] = await writer.select().from(workflowRuns).where(eq(workflowRuns.id, candidate.run.id)).for("update");
        if (!currentRun) return false;
        const [stepRun] = await writer.select().from(workflowStepRuns).where(and(
          eq(workflowStepRuns.id, candidate.stepRun.id),
          eq(workflowStepRuns.workflowRunId, currentRun.id),
        )).for("update");
        return write(writer, currentRun, stepRun);
      });
    },
  });
}





export async function processQueuedWorkflowToolStepRuns(
  db: Db,
  options: { limit?: number; now?: Date } = {},
): Promise<WorkflowToolStepQueueDispatchResult> {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  // A nested sync cannot observe correction files or take a late quality prefix. Admit issued
  // targets here on the existing root queue tick, including a prior failed/completed QA attempt.
  if (!is(db, PgTransaction)) {
    const correctionRows = await db
      .select({ stepRun: workflowStepRuns, run: workflowRuns, definition: workflowDefinitions })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .innerJoin(workflowDefinitions, eq(workflowRuns.workflowId, workflowDefinitions.id))
      .where(and(eq(workflowRuns.status, "running"), isNotNull(workflowStepRuns.issueId),
        inArray(workflowStepRuns.status, ["pending", "running", "failed", "completed"]), workflowToolQueueCandidate()))
      .orderBy(asc(workflowStepRuns.startedAt), asc(workflowStepRuns.id))
      .limit(limit);
    for (const row of correctionRows) {
      const context = await loadWorkflowExecutionContext(db, row.run.id);
      const step = context.steps.find(s => s.id === row.stepRun.stepId);
      if (!step || step.triggerOn === "escalation"
        || isRetryDelayBlockingDispatch(row.stepRun.metadata, options.now ?? new Date())) continue;
      const launched = getDynamicLaunchStepIds(context);
      if (launched && !launched.has(step.id)) continue;
      const correction = await readWorkflowToolCorrection(db, row.run, row.stepRun, step);
      if (!correction || hasWorkflowToolCorrectionInvocation(row.stepRun, correction)) continue;
      await startIssueLessToolStepRun({ db, run: row.run, definition: context.definition,
        step, steps: context.steps, stepRun: row.stepRun, now: options.now ?? new Date() });
    }
  }
  const orphanReconcile = await reconcileOrphanedWorkflowToolStepClaims(db, { ...options, limit });
  const queuedRows = await db
    .select({ stepRun: workflowStepRuns, run: workflowRuns, definition: workflowDefinitions })
    .from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .innerJoin(workflowDefinitions, eq(workflowRuns.workflowId, workflowDefinitions.id))
    .where(and(
      eq(workflowRuns.status, "running"),
      eq(workflowStepRuns.status, "running"),
      workflowToolQueueCandidate(),
      isNull(workflowStepRuns.lastDispatchAcceptedAt),
      isNull(workflowStepRuns.lastDispatchErrorAt),
      sql`${workflowStepRuns.lastDispatchRequestId} is not null`,
    ))
    .orderBy(asc(workflowStepRuns.startedAt), asc(workflowStepRuns.id))
    .limit(limit);

  const result: WorkflowToolStepQueueDispatchResult = {
    claimedCount: 0,
    executedCount: 0,
    failedCount: orphanReconcile.orphanedCount,
    skippedCount: orphanReconcile.skippedCount,
  };

  for (const row of queuedRows) {
    const now = options.now ?? new Date();
    // [Task5a2a] 활성화/claim/tool call 전에 각 선택 행의 캡처 실행정의를 로드하고 delegation 기본
    //   title 은 캡처 name(projected definition)에서 만든다. persisted toolInvocation 권위 유지.
    const execution = await loadExecutionDefinition(db, row.run.id, { requireHistorical: false });
    const steps = execution.steps;
    const step = steps.find((candidate) => candidate.id === row.stepRun.stepId);
    if (!step || (!isIssueLessToolStep(step) && !(row.stepRun.issueId && isQaCorrectionToolStep(step)))) {
      result.skippedCount += 1;
      continue;
    }
    // [when:always / edge gate] A queued issue-less tool row can outlive a non-terminal predecessor, so
    //   re-check classifyStepActivation against current step-run states and skip (not fail) to re-dispatch.
    const activationPreds = buildPredFactsMap(steps, buildStepRunMap(
      await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, row.run.id)),
    ));
    // [S5/F4] tx 밖에서는 Rust activate 배치로 이 row 의 run 판정을 묶는다(1 spawn/row). tx 안은
    //   서브프로세스 스폰 금지이므로, 그리고 Map miss 시에는 per-step TS 판정으로 보전한다.
    const activation = (is(db, PgTransaction)
      ? null
      : (await activateStepsWithNodeFallback(steps, activationPreds)).get(step.id))
      ?? classifyStepActivation(step, activationPreds);
    if (!activation.runnable) {
      result.skippedCount += 1;
      continue;
    }
    // [owner plan admission] 오래된 owner 계획 intent 소유 run 의 실제 실행 admission 은 연기한다(스텝은 queued 유지).
    if (!(await ownerPlanExecutionIntentCurrent(db, row.run.companyId, { runMetadata: row.run.metadata, stepMetadata: row.stepRun.metadata }))) { result.skippedCount += 1; continue; }

    const correction = row.stepRun.issueId
      ? await readWorkflowToolCorrection(db, row.run, row.stepRun, step) : null;
    const invocation = getMetadataRecord(row.stepRun.metadata, "toolInvocation");
    const requestId = readMetadataString(invocation.requestId) ?? readMetadataString(row.stepRun.lastDispatchRequestId);
    const toolName = readMetadataString(invocation.toolName) ?? getSingleToolStepName(step);
    if (row.stepRun.issueId) {
      if (!correction || !hasWorkflowToolCorrectionInvocation(row.stepRun, correction)
        || invocation.requestId !== requestId || toolName !== getSingleToolStepName(step)
        || !Object.prototype.hasOwnProperty.call(invocation, "args")) {
        result.skippedCount += 1;
        continue;
      }
      readFrozenArtifactAttempt(row.stepRun.metadata.artifactExecution,
        { executionGeneration: row.stepRun.executionGeneration, requestId: requestId! });
    }
    // [arg hygiene] 저장된 인자 재사용 시에도 셸 이스케이프 잔여($/, $')를 정화한다 —
    // 렌더 직후 값과 동일한 위생 보장(2026-09-02 enqueue 오염 사고).
    const hasPersistedArgs = Object.prototype.hasOwnProperty.call(invocation, "args");
    const queuedArtifactExecution = !hasPersistedArgs && requestId && row.stepRun.metadata.artifactExecution
      ? readFrozenArtifactAttempt(row.stepRun.metadata.artifactExecution,
        { executionGeneration: row.stepRun.executionGeneration, requestId })
      : null;
    const args = hasPersistedArgs
      ? stripShellEscapeResidue(invocation.args)
      : await resolveWorkflowToolStepArgsViaWorkflowCore({
        db,
        run: row.run,
        step: step as PersistedWorkflowStep,
        workflowSteps: steps,
        consumerStepRunId: row.stepRun.id,
        consumerArtifactContract: queuedArtifactExecution?.contract,
      });
    if (!requestId) {
      await failToolStepRunWithDispatchError({
        db,
        step,
        stepRun: row.stepRun,
        now,
        requestId: `${row.run.id}:${step.id}:${Date.now()}`,
        toolName,
        args,
        error: "Workflow tool step queue entry is missing a dispatch request id.",
        provenance: { run: row.run, source: "workflow_tool_queue" },
      });
      await syncWorkflowRunState(db, row.run.id, "workflow_tool_queue");
      result.failedCount += 1;
      continue;
    }

    const metadata = normalizeRecord(row.stepRun.metadata);
    const claimedMetadata: Record<string, unknown> = {
      ...metadata,
      toolQueue: {
        ...getMetadataRecord(metadata, "toolQueue"),
        status: "claimed",
        claimedAt: now.toISOString(),
      },
      toolInvocation: {
        ...invocation,
        requestId,
        toolName,
        args,
        dispatchedAt: now.toISOString(),
      },
    };

    // [Task6b-2 bounded queue-claim lock] 기존 conditional claim UPDATE 를 apply 와 같은
    //   mission→run→steps FOR UPDATE 순서의 짧은 tx 안에서 실행한다(serialization 헬퍼 재사용,
    //   SQL 중복 없음). claim 결과 판정(0 rows skip) 이후 위임/executor dispatch, complete/fail 은
    //   잠금 밖 기존 경로 그대로다. mission 미연결 ordinary run 은 잠글 mission 이 없으므로
    //   기존 direct claim 을 유지한다(serialization 실패 시 스킵, 다음 틱 재시도).
    const claimStepRun = (executor: Pick<ResumeMutationTransaction, "update">) => executor
      .update(workflowStepRuns)
      .set({
        lastDispatchAcceptedAt: now,
        metadata: claimedMetadata,
      })
      .where(and(
        eq(workflowStepRuns.id, row.stepRun.id),
        eq(workflowStepRuns.status, "running"),
        isNull(workflowStepRuns.lastDispatchAcceptedAt),
        isNull(workflowStepRuns.lastDispatchErrorAt),
        eq(workflowStepRuns.lastDispatchRequestId, requestId),
      ))
      .returning()
      .then((rows) => rows[0] ?? null);
    const claimedStepRun = correction
      ? await withWorkflowToolCorrection({ db, run: row.run, stepRun: row.stepRun, step, correction }, claimStepRun)
      : row.run.missionId === null
      ? await claimStepRun(db)
      : await withResumeSerialization(db, {
        companyId: row.run.companyId,
        missionId: row.run.missionId,
        runId: row.run.id,
      }, (lock) => claimStepRun(lock.tx)).catch((err: unknown) => {
        // [s25-error-obs] claim 실패(진짜 DB/serialization 오류)와 lost race(rows[0] 없음)를 구분해 관측한다.
        //   기존 동작(null 반환 → skippedCount 증가, 다음 틱 재시도)은 그대로 유지한다.
        logger.warn({ err, workflowRunId: row.run.id, stepRunId: row.stepRun.id, requestId },
          "Workflow tool step claim transaction failed; skipping this tick (existing behavior)");
        return null;
      });

    if (!claimedStepRun) {
      result.skippedCount += 1;
      continue;
    }
    result.claimedCount += 1;

    try {
      if (toolName === "delegate_to_company") {
        const { startDelegatedWorkflowStep } = await import("../workflow-delegations.js");
        const delegated = await startDelegatedWorkflowStep({
          db,
          run: row.run,
          definition: projectExecutionDefinition(row.definition, execution),
          step,
          stepRun: claimedStepRun,
          args,
          now,
        });
        if (!delegated) {
          await failToolStepRunWithDispatchError({
            db,
            step,
            stepRun: claimedStepRun,
            now,
            requestId,
            toolName,
            args,
            error: "Workflow delegation tool step could not be started.",
            provenance: { run: row.run, source: "workflow_tool_queue" },
          });
          await syncWorkflowRunState(db, row.run.id, "workflow_tool_queue");
          result.failedCount += 1;
        } else {
          result.executedCount += 1;
        }
        continue;
      }

      // [machine-check gates] Reserved in-process verifier: no registry row, no
      // plugin dispatch, no tool executor. Deterministic code-level predicates
      // run here; the verdict flows through the standard structural completion
      // path (ledger row on pass, failed step + existing retry on failure).
      if (toolName === STEP_MACHINE_CHECKS_TOOL) {
        const gateArgs = args && typeof args === "object" && !Array.isArray(args)
          ? args as Record<string, unknown>
          : {};
        const machinePaths = await resolveMissionWorkProductPaths(db, {
          companyId: row.run.companyId,
          missionId: row.run.missionId,
          workflowRunId: row.run.id,
          stepId: step.id,
        });
        const evaluation = await evaluateStepMachineChecks({
          checks: gateArgs.machineChecks,
          resolvePath: (tokened) => UNRESOLVED_WORKFLOW_TOKEN_RE.test(tokened) ? null : tokened,
          workspaceCwd: machinePaths?.workProductRoot ?? process.cwd(),
        });
        const failure = evaluation.ok ? null : renderMachineCheckFailure(evaluation.results);
        await completeWorkflowToolStepFromResult(db, {
          companyId: row.run.companyId,
          stepRunId: claimedStepRun.id,
          requestId,
          workflowRunId: row.run.id,
          stepId: step.id,
          toolName,
          success: evaluation.ok,
          stdout: JSON.stringify(evaluation),
          ...(evaluation.ok ? {
            data: {
              ok: true,
              verdict: "pass",
              results: evaluation.results,
              producerStepId: typeof gateArgs.producerStepId === "string" ? gateArgs.producerStepId : null,
            },
          } : {}),
          stderr: failure ?? "",
          exitCode: evaluation.ok ? 0 : 1,
          ...(failure ? { error: failure } : {}),
        });
        if (evaluation.ok) result.executedCount += 1;
        else result.failedCount += 1;
        continue;
      }

      if (!workflowToolStepExecutor) {
        await failToolStepRunWithDispatchError({
          db,
          step,
          stepRun: claimedStepRun,
          now,
          requestId,
          toolName,
          args,
          error: "Workflow tool step executor is not configured.",
          provenance: { run: row.run, source: "workflow_tool_queue" },
        });
        await syncWorkflowRunState(db, row.run.id, "workflow_tool_queue");
        result.failedCount += 1;
        continue;
      }

      const persistedStep = step as PersistedWorkflowStep;
      const agentName = typeof persistedStep.agentName === "string" ? persistedStep.agentName.trim() : undefined;
      const originalAuthority = captureWorkflowToolStepOriginalAuthority({
        run: row.run, stepRun: claimedStepRun, requestId,
      });
      const executionRequest: WorkflowToolStepExecutionRequest = {
        companyId: row.run.companyId,
        workflowRunId: row.run.id,
        workflowId: row.definition.id,
        stepId: step.id,
        stepRunId: claimedStepRun.id,
        toolName,
        args,
        requestId,
        executionGeneration: claimedStepRun.executionGeneration,
        originalAuthority: structuredClone(originalAuthority),
        agentId: (typeof step.agentId === "string" && step.agentId.trim())
          ? step.agentId.trim()
          : (typeof step.assigneeAgentId === "string" ? step.assigneeAgentId.trim() : undefined),
        agentName,
      };
      const expectedRequest = structuredClone(executionRequest);
      const dispatchResult = await workflowToolStepExecutor(executionRequest);
      if (dispatchResult && Object.prototype.hasOwnProperty.call(dispatchResult, "retainedUnsentRelease")) {
        const contradictory = dispatchResult.accepted !== true || dispatchResult.duplicate === true ||
          Object.prototype.hasOwnProperty.call(dispatchResult, "deferredBeforeStart");
        if (contradictory || !validRetainedUnsentRelease(dispatchResult.retainedUnsentRelease,
          expectedRequest, originalAuthority)) {
          logger.warn({ workflowRunId: row.run.id, stepRunId: claimedStepRun.id, requestId },
            "Retained workflow tool release result was invalid; leaving the claim held");
        }
        result.skippedCount += 1;
        continue;
      }
      if (dispatchResult?.deferredBeforeStart) {
        try {
          await releaseDeferredWorkflowToolClaim({
            db, run: row.run, step, claimedStepRun, requestId,
            deferred: dispatchResult.deferredBeforeStart, correction,
          });
        } catch (error) {
          if (error instanceof DeferredWorkflowToolClaimScopeError) throw error;
          logger.warn({ error, workflowRunId: row.run.id, stepRunId: claimedStepRun.id, requestId },
            "Deferred workflow tool claim could not be restored; leaving the claim for existing recovery");
        }
        result.skippedCount += 1;
        continue;
      }
      if (dispatchResult?.accepted === false) {
        await failToolStepRunWithDispatchError({
          db,
          step,
          stepRun: claimedStepRun,
          now,
          requestId,
          toolName,
          args,
          error: "Workflow tool step executor rejected the queued request.",
          provenance: { run: row.run, source: "workflow_tool_queue" },
        });
        await syncWorkflowRunState(db, row.run.id, "workflow_tool_queue");
        result.failedCount += 1;
        continue;
      }
      result.executedCount += 1;
    } catch (error) {
      await failToolStepRunWithDispatchError({
        db,
        step,
        stepRun: claimedStepRun,
        now,
        requestId,
        toolName,
        args,
        error,
        provenance: { run: row.run, source: "workflow_tool_queue" },
      });
      await syncWorkflowRunState(db, row.run.id, "workflow_tool_queue");
      result.failedCount += 1;
    }
  }

  return result;
}



export async function completeWorkflowToolStepFromResult(
  db: Db,
  input: {
    companyId: string;
    stepRunId: string;
    success: boolean;
    requestId?: string;
    workflowRunId?: string;
    stepId?: string;
    toolName?: string;
    stdout?: string;
    data?: unknown;
    artifactPath?: string; toolArtifactReceipt?: unknown;
    stderr?: string;
    exitCode?: number | null;
    error?: string;
    failure?: unknown;
    allowTerminalRecovery?: boolean;
  },
): Promise<WorkflowExecutionResult | null> {
  return acceptWorkflowToolResult(db, input, {
    normalizeRecord,
    getMetadataRecord,
    readMetadataString,
    buildWorkflowStepRunMetadata,
    getWorkflowExecutionResultSnapshot,
    syncWorkflowRunState,
  });
}
