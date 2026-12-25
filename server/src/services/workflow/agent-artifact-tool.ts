import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { heartbeatRuns, issues, workflowRuns, workflowStepRuns, type Db } from '@paperwork/db';
import { HttpError, unprocessable, conflict } from '../../errors.js';
import { logger } from '../../middleware/logger.js';
import { producerAttempt } from '../work-products/producer-attempt.js';
import { lockProducerSelection } from '../work-products/producer-selection-lock.js';
import { artifactAttemptMetadata, freezeCompanyArtifactAttempt } from './artifact-attempt-start.js';
import { captureQaDispatch } from './qa-dispatch-guard.js';
import { loadExecutionDefinition, type LoadedExecutionDefinition } from './execution-definition.js';
import type { FrozenArtifactAttempt } from './artifact-contract-runtime.js';
import { readObject, resolveWorkflowRunStepEnv } from './core-tool-context.js';
import { resolveWorkflowToolStepArgs } from './tool-step-args.js';
import { collectArtifactReferences } from './step-artifact-references.js';
import { verifyArtifactStepCompletion } from './artifact-step-result.js';
import { readWorkflowRetryMetadata } from './retry-policy.js';
import { setWorkflowStepRunStatus } from './step-status-fencing.js';
import type { executeCoreWorkflowTool, CoreWorkflowToolExecutionResult } from './core-tool-executor.js';

type CoreInput = Parameters<typeof executeCoreWorkflowTool>[0];
type Binding = Awaited<ReturnType<typeof bindAttempt>>;
const bindingRequired = () => unprocessable('artifact_tool_step_binding_required');

/** [plan-tool-binding S1-9, run 1c8d71ae] A publication-verify tool called by the agent resolves
 *  exactly its receipt argument from the step definition through the frozen registered contract:
 *  the verified machine tool result overrides whatever the agent sent for it (raw template, copy
 *  path, or stale value), every other argument stays exactly as the agent sent it, and an
 *  unresolved receipt refuses the call before anything is stored. The step's own selectors are
 *  passed as undefined for this one call: only the receipt argument is resolved here, so the
 *  step's selectors for other arguments would fail as workproduct_selector_unused_reference, and
 *  the receipt must come only from the tool result, never from a fallback copy. */
async function resolveAgentVerifyReceiptArguments(db: Db, input: {
  run: typeof workflowRuns.$inferSelect;
  step: LoadedExecutionDefinition['steps'][number];
  steps: LoadedExecutionDefinition['steps'];
  frozen: FrozenArtifactAttempt;
  stepRunId: string;
  agentParameters: unknown;
}): Promise<unknown> {
  const contract = input.frozen.contract;
  if (contract.role !== 'publication-verify') return input.agentParameters;
  const receiptParam = contract.consumerParams?.receipt;
  if (typeof receiptParam !== 'string') return input.agentParameters;
  const template = readObject(input.step.toolArgs)[receiptParam];
  // A literal value or no value keeps today's behavior: the agent's arguments are used as sent.
  if (typeof template !== 'string' || collectArtifactReferences(template).size === 0) return input.agentParameters;
  const resolved = await resolveWorkflowToolStepArgs({ db, run: input.run, consumerStepRunId: input.stepRunId,
    workflowSteps: input.steps, step: { ...input.step, workProductSelectors: undefined,
      toolArgs: { [receiptParam]: template } }, consumerArtifactContract: contract });
  return { ...readObject(input.agentParameters), [receiptParam]: readObject(resolved)[receiptParam] };
}

async function bindAttempt(input: CoreInput) {
  const { db, companyId } = input;
  const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.heartbeatRunId!));
  if (!heartbeat || heartbeat.companyId !== companyId || heartbeat.agentId !== input.agentId
    || heartbeat.status !== 'running' || !heartbeat.issueId || heartbeat.workflowExecutionGeneration === null) throw bindingRequired();
  const candidates = await db.select().from(workflowStepRuns).where(heartbeat.workflowStepRunId
    ? eq(workflowStepRuns.id, heartbeat.workflowStepRunId) : eq(workflowStepRuns.issueId, heartbeat.issueId));
  if (candidates.length !== 1) throw bindingRequired();
  const observed = candidates[0];
  return db.transaction(async tx => {
    // Existing producer/engine lock order; no locks are held while the tool runs.
    const locked = await lockProducerSelection(tx, { companyId, workflowRunId: observed.workflowRunId,
      stepRunIds: [observed.id] }, 'update');
    const run = locked.run; let stepRun = locked.steps[0];
    const [current] = await tx.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, heartbeat.id));
    const [issue] = await tx.select().from(issues).where(eq(issues.id, heartbeat.issueId!));
    if (!run || run.status !== 'running' || !stepRun
      || stepRun.issueId !== heartbeat.issueId || stepRun.executionGeneration !== heartbeat.workflowExecutionGeneration
      || !current || current.status !== 'running' || current.companyId !== companyId || current.agentId !== input.agentId
      || current.issueId !== heartbeat.issueId || current.workflowStepRunId !== heartbeat.workflowStepRunId
      || current.workflowExecutionGeneration !== heartbeat.workflowExecutionGeneration
      || !issue || issue.companyId !== companyId || issue.missionId !== run.missionId || issue.assigneeAgentId !== input.agentId)
      throw bindingRequired();
    // [S1-18] An immediately started retry dispatches its run while the step is still
    // pending. Only the exact run that owns this issue's execution may adopt that step,
    // and only while its retry metadata is valid and dispatching.
    // [S1-39] A rework (iterationIndex > 0) has no retry mark at all: its directly started
    // run — the direct enqueue branch leaves the step pending for the whole run — may adopt
    // the pending step too. A present but malformed or waiting mark is still refused: the
    // raw metadata value is checked because readWorkflowRetryMetadata also returns null
    // for a malformed mark (review 2 note 5).
    const pendingRetry = stepRun.status === 'pending';
    if (pendingRetry) {
      if (heartbeat.workflowStepRunId !== stepRun.id) throw bindingRequired();
      if (issue.executionRunId !== heartbeat.id) throw bindingRequired();
      const rawWorkflowRetry = readObject(stepRun.metadata).workflowRetry;
      const retry = readWorkflowRetryMetadata(rawWorkflowRetry);
      const reworkWithoutRetryMark = (rawWorkflowRetry === undefined || rawWorkflowRetry === null)
        && (stepRun.iterationIndex ?? 0) > 0;
      if (retry) {
        if (retry.state !== 'dispatching') throw bindingRequired();
      } else if (!reworkWithoutRetryMark) {
        throw bindingRequired();
      }
    } else if (stepRun.status !== 'running') throw bindingRequired();
    if (!pendingRetry && issue.executionRunId && issue.executionRunId !== heartbeat.id) throw bindingRequired();
    // Original server wake proves retry + iteration too; a late heartbeat cannot adopt a reworked row.
    try { await producerAttempt(tx, current, stepRun); } catch { throw bindingRequired(); }
    if (pendingRetry) {
      // Same transaction and generation: any later refusal rolls this move back.
      const startedAt = current.startedAt ?? new Date();
      const started = await setWorkflowStepRunStatus(tx as unknown as Db, {
        stepRunId: stepRun.id,
        status: 'running',
        patch: { startedAt, completedAt: null },
        expectedStatuses: ['pending'],
        extraConditions: [eq(workflowStepRuns.executionGeneration, heartbeat.workflowExecutionGeneration!)],
      });
      if (!started) throw bindingRequired();
      stepRun = started;
    }
    const execution = await loadExecutionDefinition(tx, run.id, { requireHistorical: false });
    const step = execution.steps.find(s => s.id === stepRun.stepId);
    if (!step || !step.agentId || step.agentId !== input.agentId) throw bindingRequired();
    // One in-flight artifact call per step, across tools and server processes. Never steal a
    // claimed request on a timer. A claim is replaceable only by DB state: a different attempt,
    // or its owning heartbeat is no longer running (crash/finalize left the claim unsettled).
    const claim = readObject(stepRun.metadata.toolQueue);
    const priorAttempt = [claim.executionGeneration, claim.retryCount, claim.iterationIndex];
    const currentAttempt = [stepRun.executionGeneration, stepRun.retryCount, stepRun.iterationIndex];
    const replacedAttempt = priorAttempt.every(n => typeof n === 'number')
      && priorAttempt.some((n, i) => n !== currentAttempt[i]);
    let ownerEnded = false;
    if (claim.status === 'claimed' && !replacedAttempt && typeof claim.heartbeatRunId === 'string') {
      const [owner] = await tx.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, claim.heartbeatRunId));
      ownerEnded = !owner || owner.status !== 'running';
    }
    if (claim.status === 'claimed' && !replacedAttempt && !ownerEnded) throw conflict('artifact_tool_step_call_in_progress');
    const requestId = randomUUID(), now = new Date();
    const frozen = await freezeCompanyArtifactAttempt({ db: tx as unknown as Db, companyId, toolName: input.toolName,
      step, executionGeneration: stepRun.executionGeneration, requestId });
    if (!frozen) throw unprocessable('artifact_contract_required');
    // [plan-tool-binding S1-9] Resolve the publication-verify receipt from the step definition
    // before the attempt is stored: a refusal must leave no invocation, claim or dispatch evidence.
    const parameters = await resolveAgentVerifyReceiptArguments(tx as unknown as Db, {
      run, step, steps: execution.steps, frozen, stepRunId: stepRun.id, agentParameters: input.parameters });
    const metadata = artifactAttemptMetadata(stepRun.metadata, frozen);
    // A later invocation supersedes only this step's evidence, never an earlier QA step's.
    delete metadata.toolArtifactRequest; delete metadata.toolArtifactReceipt; delete metadata.toolResult; delete metadata.cacheHit;
    Object.assign(metadata, { toolInvocation: { requestId, toolName: input.toolName, args: parameters,
      dispatchedAt: now.toISOString() }, toolQueue: { status: 'claimed', claimedAt: now.toISOString(), heartbeatRunId: heartbeat.id,
        executionGeneration: stepRun.executionGeneration, retryCount: stepRun.retryCount, iterationIndex: stepRun.iterationIndex } });
    await tx.update(workflowStepRuns).set({ lastDispatchRequestId: requestId, lastDispatchAttemptAt: now,
      lastDispatchAcceptedAt: now, lastDispatchErrorAt: null, lastDispatchErrorSummary: null, metadata })
      .where(eq(workflowStepRuns.id, stepRun.id));
    const scope = { companyId, workflowRunId: run.id, stepRunId: stepRun.id, stepId: stepRun.stepId, requestId };
    let dispatch: Awaited<ReturnType<typeof captureQaDispatch>>;
    try { dispatch = await captureQaDispatch({ db, ...scope }, tx); } catch { throw bindingRequired(); }
    if (frozen.contract.role === 'qa') {
      // Establish the same exact input pin as engine dispatch, inside the attempt lock.
      // Parameters/prose never supply a missing contract or choose a producer.
      const contract = readObject(readObject(step).toolArtifactContract);
      if (typeof contract.inputStepId !== 'string') throw new Error('qa_artifact_input_contract_required');
      await resolveWorkflowToolStepArgs({ db: tx as unknown as Db, run, consumerStepRunId: scope.stepRunId,
        workflowSteps: execution.steps, step: { ...step, toolArgs: { input: `{$steps.${contract.inputStepId}.workProductPath}` } } });
    }
    return { scope, run, stepRun, step, dispatch, parameters };
  });
}

async function storeResult(db: Db, binding: Binding, result: Awaited<ReturnType<typeof executeCoreWorkflowTool>>) {
  const { scope } = binding;
  await binding.dispatch.assertCurrent();
  const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, scope.stepRunId));
  if (!stepRun) throw new Error('qa_artifact_request_stale');
  // Exactly the engine's receipt/byte verifier, without its step-completion side effect.
  const verified = await verifyArtifactStepCompletion({ run: binding.run, stepRun }, readObject(binding.step).toolArtifactContract,
    { success: result.status === 200, requestId: scope.requestId, toolArtifactReceipt: result.toolArtifactReceipt,
      artifactPath: result.artifactPath, data: result.body.data });
  const receipt = verified?.receipt;
  const artifactPath = receipt ? path.join(receipt.outputRoot, receipt.relativePath) : result.artifactPath;
  const stored = { toolResult: { requestId: scope.requestId, toolName: readObject(stepRun.metadata.toolInvocation).toolName,
    success: result.status === 200, data: result.body.data, ...(artifactPath && !receipt ? { artifactPath } : {}),
    error: result.body.error ?? null, completedAt: new Date().toISOString() }, ...(receipt ? { toolArtifactReceipt: receipt } : {}) };
  await db.transaction(async tx => {
    await lockProducerSelection(tx, { companyId: scope.companyId, workflowRunId: scope.workflowRunId,
      stepRunIds: [scope.stepRunId] }, 'update');
    await binding.dispatch.assertCurrent();
    const updated = await tx.update(workflowStepRuns).set({ metadata: sql`${workflowStepRuns.metadata} || ${JSON.stringify(stored)}::jsonb` })
      .where(and(eq(workflowStepRuns.id, scope.stepRunId), eq(workflowStepRuns.status, 'running'),
        eq(workflowStepRuns.executionGeneration, binding.stepRun.executionGeneration), eq(workflowStepRuns.retryCount, binding.stepRun.retryCount),
        eq(workflowStepRuns.iterationIndex, binding.stepRun.iterationIndex), eq(workflowStepRuns.lastDispatchRequestId, scope.requestId)))
      .returning({ id: workflowStepRuns.id });
    if (updated.length !== 1) throw new Error('qa_artifact_request_stale');
  });
  return receipt ? { ...result, artifactPath, body: { ...result.body, data: { ...readObject(result.body.data), artifactPath } } } : result;
}

/** Server-only entry: no binding field or attempt identity is read from tool parameters. */
export async function executeAgentArtifactTool(input: CoreInput, execute: typeof executeCoreWorkflowTool): Promise<CoreWorkflowToolExecutionResult> {
  let binding: Binding | undefined;
  try {
    binding = await bindAttempt(input);
    const { scope } = binding;
    const { heartbeatRunId: _, ...coreInput } = input;
    const stepEnv = await resolveWorkflowRunStepEnv(input.db, scope);
    const result = await execute({ ...coreInput, parameters: binding.parameters, ...scope,
      artifactDispatch: binding.dispatch, issueId: binding.stepRun.issueId,
      stepEnv: { ...stepEnv, PAPERCLIP_WORKFLOW_STEP_ID: scope.stepId } });
    return await storeResult(input.db, binding, result);
  } catch (error) {
    const status = error instanceof HttpError && error.status === 409 ? 409 as const : 422 as const;
    return { status, body: { error: error instanceof Error ? error.message : String(error), source: 'core' as const, tool: input.toolName } };
  } finally {
    // Settling must not replace the call's real result; an unsettled claim is recovered at the
    // next bind once its owning heartbeat is no longer running.
    if (binding) try {
      const settledAt = new Date().toISOString();
      const settlement = { status: 'settled', settledAt, requestId: binding.scope.requestId };
      await input.db.update(workflowStepRuns).set({ metadata:
        sql`case when jsonb_typeof(${workflowStepRuns.metadata}->'toolQueue') = 'object' then jsonb_set(${workflowStepRuns.metadata}, '{toolQueue}', (${workflowStepRuns.metadata}->'toolQueue') || ${JSON.stringify(settlement)}::jsonb, false) else ${workflowStepRuns.metadata} end` })
        .where(and(eq(workflowStepRuns.id, binding.scope.stepRunId), eq(workflowStepRuns.lastDispatchRequestId, binding.scope.requestId),
          eq(workflowStepRuns.executionGeneration, binding.stepRun.executionGeneration), eq(workflowStepRuns.retryCount, binding.stepRun.retryCount),
          eq(workflowStepRuns.iterationIndex, binding.stepRun.iterationIndex)));
    } catch (error) {
      logger.warn({ err: error, stepRunId: binding.scope.stepRunId, requestId: binding.scope.requestId },
        'agent artifact tool claim settle failed');
    }
  }
}
