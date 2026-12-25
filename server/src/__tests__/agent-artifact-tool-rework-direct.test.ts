// server/src/__tests__/agent-artifact-tool-rework-direct.test.ts
//
// [purpose] S1-39: a reworked step stays `pending` during its whole run
//   (dag-rework-observation isPendingReworkAwaitingCurrentIssueCompletion), and
//   workflow/agent-artifact-tool.ts bindAttempt accepted a pending step only with
//   workflowRetry state `dispatching` (the S1-18 immediate-retry rule). A rework has
//   no retry mark, so the agent of a directly started rework run got
//   422 artifact_tool_step_binding_required.
// [rule 3] a pending step may also be adopted when it is a rework: iterationIndex > 0
//   and metadata.workflowRetry raw-absent (undefined or null). A present but
//   malformed or waiting retry mark is still refused. All other S1-18 conditions stay
//   required: the heartbeat names this step run, issue.executionRunId is this
//   heartbeat, equal generation, producerAttempt succeeds, same transaction,
//   compare-and-set pending -> running with the generation condition.
// [E] red on main: the direct rework run call returns 422; after the fix it is
//   accepted, the step runs at iteration 1, the issue-done completion sync completes
//   iteration 1 and the downstream publication input still resolves the fresh receipt
//   (startedAt must not make the new evidence stale).
// [F] refused as today: an old heartbeat after the reset, a heartbeat that does not
//   own the issue, a pending first iteration, a pending rework with a waiting or
//   malformed retry mark.
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { heartbeatRuns, issues, workflowStepRuns } from '@paperwork/db';
import { agentArtifactFixture } from './helpers/agent-artifact-tool-fixture.js';
import { admittedProducer } from './helpers/admitted-producer.js';
import { resetStepRunForRework } from '../services/workflow/control-flow/step-reset.js';
import { buildWorkflowReworkContract } from '../services/workflow/control-flow/rework-contract.js';
import { syncWorkflowRunState } from '../services/workflow/dag-engine.js';
import { readObject } from '../services/workflow/core-tool-context.js';

// Several real DB admissions and byte-verified tool processes per scenario.
vi.setConfig({ testTimeout: 60_000 });

type Fixture = Awaited<ReturnType<typeof agentArtifactFixture>>;

const metadataOf = (step: { metadata: unknown }) => readObject(step.metadata);

/** A directly started run for the current attempt of the qa step: real admission +
 *  real claim (the same admission the direct enqueue branch produces), step status
 *  untouched — the S1-39 pending-during-the-whole-run shape. */
async function startDirectReworkRun(f: Fixture) {
  const heartbeatId = randomUUID();
  await admittedProducer(f.db, { companyId: f.companyId, agentId: f.agentId, issueId: f.calls.qa.issueId,
    stepRunId: f.qaId, heartbeatId, status: 'running' });
  const [previous] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, f.calls.qa.heartbeatId));
  await f.db.update(heartbeatRuns).set({ contextSnapshot: previous.contextSnapshot }).where(eq(heartbeatRuns.id, heartbeatId));
  await f.db.update(issues).set({ executionRunId: heartbeatId }).where(eq(issues.id, f.calls.qa.issueId));
  f.calls.qa.heartbeatId = heartbeatId;
  return heartbeatId;
}

/** The production rework shape: reset with an archived iteration-0 attempt and a QA
 *  rework contract (the contract that makes the DAG sync send its own resume wake). */
async function reworkQaStep(f: Fixture) {
  await resetStepRunForRework({ db: f.db, companyId: f.companyId, stepRun: await f.step('qa'),
    attempt: { iteration: 0, verdict: 'request_changes', failureReasons: ['fixture qa request changes'],
      completedAt: new Date().toISOString() },
    reason: 'back_edge_qa_request_changes',
    reworkContract: buildWorkflowReworkContract({ producerStepId: 'qa',
      qaFeedbacks: [{ qaStepId: 'qa', qaIssueId: f.calls.qa.issueId, feedback: 'rework the receipt' }],
      currentIteration: 0, maxIterations: 2 }) });
}

it('E: a directly started rework run adopts its pending step and iteration 1 completes with fresh downstream evidence', async () => {
  const f = await agentArtifactFixture();
  await reworkQaStep(f);
  const reset = await f.step('qa');
  expect(reset).toMatchObject({ status: 'pending', iterationIndex: 1 });
  expect(metadataOf(reset).workflowRetry).toBeUndefined();

  const heartbeatId = await startDirectReworkRun(f);
  expect((await f.step('qa')).status).toBe('pending');
  const [run] = await f.db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, heartbeatId));

  const result = await f.call('qa');
  expect(result.status, JSON.stringify(result.body)).toBe(200);

  const after = await f.step('qa');
  expect(after.status).toBe('running');
  expect(after.iterationIndex).toBe(1);
  // startedAt is the owning heartbeat's start: evidence produced inside this run stays fresh.
  expect(after.startedAt).toEqual(run!.startedAt);
  // Exactly one claim for this attempt: the tool queue was claimed by this heartbeat and
  // settled when the call returned (the in-flight claim guard replaces it per attempt).
  expect(metadataOf(after).toolQueue).toMatchObject({ status: 'settled', heartbeatRunId: heartbeatId,
    retryCount: after.retryCount, iterationIndex: 1 });
  expect(after.lastDispatchRequestId).toBe(metadataOf(after).toolArtifactReceipt.requestId);
  expect(metadataOf(after).toolArtifactReceipt).toMatchObject({ iterationIndex: 1 });

  // Completion: the issue is done after the run stored its evidence, then the real sync.
  await f.db.update(issues).set({ status: 'done', completedAt: new Date() })
    .where(eq(issues.id, f.calls.qa.issueId));
  await syncWorkflowRunState(f.db, f.runId);
  const completed = await f.step('qa');
  expect(completed).toMatchObject({ status: 'completed', iterationIndex: 1 });
  expect(completed.startedAt).toEqual(run!.startedAt);
  // Downstream publication consumes the fresh iteration-1 receipt (condition-source freshness).
  const publisherArgs = await f.resolve('publisher');
  expect(readObject(publisherArgs).review).toBe(result.body.data.artifactPath);
});

it('E baseline: without the tool call the issue-done sync completes the same rework iteration', async () => {
  const f = await agentArtifactFixture();
  await reworkQaStep(f);
  await startDirectReworkRun(f);
  await f.db.update(issues).set({ status: 'done', completedAt: new Date() })
    .where(eq(issues.id, f.calls.qa.issueId));
  await syncWorkflowRunState(f.db, f.runId);
  const completed = await f.step('qa');
  expect(completed).toMatchObject({ status: 'completed', iterationIndex: 1 });
  expect(completed.startedAt).not.toBeNull();
});

it('F: an old heartbeat after the reset is still refused', async () => {
  const f = await agentArtifactFixture();
  const originalHeartbeat = f.calls.qa.heartbeatId;
  await reworkQaStep(f);
  // The iteration-0 heartbeat still owns the issue but can no longer prove the attempt.
  const result = await f.call('qa');
  expect(result.status, JSON.stringify(result.body)).not.toBe(200);
  expect(result.body.error, JSON.stringify(result.body)).toBe('artifact_tool_step_binding_required');
  expect(metadataOf(await f.step('qa')).toolQueue).toBeUndefined();
  void originalHeartbeat;
});

it('F: a heartbeat that does not own the issue is refused', async () => {
  const f = await agentArtifactFixture();
  await reworkQaStep(f);
  await startDirectReworkRun(f);
  const [otherRun] = await f.db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
    issueId: f.calls.qa.issueId, invocationSource: 'test', status: 'succeeded' }).returning();
  await f.db.update(issues).set({ executionRunId: otherRun!.id }).where(eq(issues.id, f.calls.qa.issueId));
  const result = await f.call('qa');
  expect(result.status).not.toBe(200);
  expect(result.body.error).toBe('artifact_tool_step_binding_required');
  expect((await f.step('qa')).status).toBe('pending');
});

it('F: a pending first iteration is refused', async () => {
  const f = await agentArtifactFixture();
  await f.db.update(workflowStepRuns).set({ status: 'pending', iterationIndex: 0, retryCount: 0 })
    .where(eq(workflowStepRuns.id, f.qaId));
  await startDirectReworkRun(f);
  const result = await f.call('qa');
  expect(result.status).not.toBe(200);
  expect(result.body.error).toBe('artifact_tool_step_binding_required');
  expect((await f.step('qa')).status).toBe('pending');
});

it.each([
  ['waiting', { state: 'waiting', retryNumber: 1, maxRetries: 2,
    nextEligibleAt: new Date().toISOString(), sourceRequestId: null, sourceCompletedAt: null, lastErrorSummary: 'boom' }],
  ['malformed', { nonsense: true }],
])('F: a pending rework with a %s retry mark is refused', async (kind, workflowRetry) => {
  const f = await agentArtifactFixture();
  await reworkQaStep(f);
  const step = await f.step('qa');
  await f.db.update(workflowStepRuns).set({ metadata: { ...metadataOf(step), workflowRetry } })
    .where(eq(workflowStepRuns.id, f.qaId));
  await startDirectReworkRun(f);
  const result = await f.call('qa');
  expect(result.status, JSON.stringify(result.body)).not.toBe(200);
  expect(result.body.error).toBe('artifact_tool_step_binding_required');
  expect((await f.step('qa')).status).toBe('pending');
});
