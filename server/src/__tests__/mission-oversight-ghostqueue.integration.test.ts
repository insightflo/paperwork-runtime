// S1-48 (rework 1): a step whose run is waiting in the queue is not a ghost — but only an
// admission that is awaiting THIS step's present start counts.
//
// The green cases (a)/(b) run the REAL promotion path (promoteViaQueue through the queue
// deps) so the queued heartbeat row has the exact production shape:
//   - the row's own typed step columns (workflow_step_run_id, workflow_execution_generation)
//     are NULL — insertQueuedHeartbeat fills neither;
//   - the wake request that created the row carries the typed step identity;
//   - created_at is the transaction-start now() of the promotion transaction, a few ms
//     before the step's JS-clock startedAt (same transaction, later clock read).
// Under main 5ef4b97bd such a row is current:false (the clock rule) with the step resolved
// through the issue fallback; rework 1 restores exactly those values and carries the
// exemption in the new awaitingStartStepId field instead. The verdict fk_fbd95e05b406 proved
// the interim wake-binding produced three real-path false negatives — an issue-bound wake
// without a typed step (P1-1), a superseded same-generation row (P1-2), and a paused agent's
// row (P1-3) — and the (c) tests below reproduce each of them red-first on ea59e8aa5.
// The liveness-lane world() fixture is deliberately not reused: its hand-written rows would
// prove neither the production clock order nor the wake binding.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, heartbeatRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import {
  CANON, database, insertQueuedStepWake, queueDeps, readStep, seedStepWorld, type StepWorld,
} from "./helpers/promoted-step-fixture.js";
import { promoteQueuedWakeupRequest as promoteViaQueue } from "../services/heartbeat-followup-queue.js";
import { markPromotedWorkflowStepRunning } from "../services/heartbeat-followup-step-promotion.js";
import { resetStepRunForRework } from "../services/workflow/control-flow/step-reset.js";
import { evaluateMissionOversightForMission, readMissionCadenceSnapshot } from "../services/mission-oversight-shadow.js";
import { createMissionOversightLivenessLane } from "../services/mission-oversight-liveness-lane.js";

vi.setConfig({ testTimeout: 30_000 });

const WAITED_MS = 40 * 60_000;
const at = (minute: number) => new Date(Date.UTC(2026, 9, 14, 0, minute));
const ago = (ms: number) => new Date(Date.now() - ms);
/** Present start 30 minutes back: inside the 5-minute orphan window's past, so the ghost
 * verdict applies while the row is not awaiting this start. */
const RUNNING_30MIN = ago(30 * 60_000);

/** Shift the promoted pair back by WAITED_MS, preserving the production few-ms gap
 * between created_at (transaction start) and startedAt (later JS clock read), so the
 * 40-minute wait is real for both the verdict and the lane's own real clock. */
async function ageFortyMinutes(runId: string, stepRunId: string) {
  const [run] = await database().select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  const step = await readStep(stepRunId);
  const shifted = (t: Date) => new Date(t.getTime() - WAITED_MS);
  await database().update(workflowStepRuns).set({ startedAt: shifted(step.startedAt!) }).where(eq(workflowStepRuns.id, stepRunId));
  await database().update(heartbeatRuns).set({ createdAt: shifted(run!.createdAt) }).where(eq(heartbeatRuns.id, runId));
}

const markers = (w: StepWorld) => database().select().from(workflowTransitionEvents).where(and(
  eq(workflowTransitionEvents.companyId, w.company.id), eq(workflowTransitionEvents.missionId, w.mission.id),
  eq(workflowTransitionEvents.eventType, "mission_oversight_liveness_wake")));

const snapshotFor = async (w: StepWorld) => {
  const s = await readMissionCadenceSnapshot(database(), w.company.id, w.mission.id);
  return s!;
};
const verdictFor = (w: StepWorld, now: Date = new Date()) =>
  evaluateMissionOversightForMission(database(), w.company.id, w.mission.id, now);

describe("S1-48 a queued run of the running step is not a ghost (embedded PostgreSQL)", () => {
  it("a: the real queued run of a running step keeps RUNNING/none after 40 minutes and the lane sends no wake", async () => {
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    expect(wake).toMatchObject({ status: "queued", runId: null,
      workflowStepRunId: w.stepRun.id, workflowExecutionGeneration: w.stepRun.executionGeneration });

    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    // Production queued shape: own typed columns NULL, the wake carries them.
    expect(promoted).toMatchObject({ status: "queued", issueId: w.issue.id, agentId: w.agent.id,
      workflowStepRunId: null, workflowExecutionGeneration: null, wakeupRequestId: wake.id });
    const promotedStep = await readStep(w.stepRun.id);
    expect(promotedStep).toMatchObject({ status: "running", executionGeneration: w.stepRun.executionGeneration });
    // The real promotion transaction: created_at (tx-start now()) precedes the step's
    // startedAt (JS clock read later in the same transaction). If this ever fails, the
    // fixture no longer reproduces the production clock order and the test must not pass.
    expect(promoted!.createdAt.getTime()).toBeLessThan(promotedStep.startedAt!.getTime());
    await ageFortyMinutes(promoted!.id, w.stepRun.id);

    const snapshot = await snapshotFor(w);
    // current and stepId equal the values of main 5ef4b97bd: the production few-ms
    // createdAt < startedAt gap (asserted above) keeps the row non-current, and the step
    // resolves through the issue fallback. The exemption rides on awaitingStartStepId,
    // which the reader proves from the wake's typed step identity — not from `current`.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: w.stepRun.id, waiting: false }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none",
        reasonCode: "running_with_queued_heartbeat" });

    const wakeHandler = vi.fn(async () => {});
    const lane = createMissionOversightLivenessLane(database(), { livenessLaneIntervalMs: 20,
      onMissionOversightLivenessGhostWakeRequested: wakeHandler });
    try {
      await lane.run();
      expect(wakeHandler).not.toHaveBeenCalled();
    } finally {
      lane.stop();
    }
    expect(await markers(w)).toHaveLength(0);
  });

  it("b: the same holds for a rework generation queued run", async () => {
    const w = await seedStepWorld({ iterationIndex: 1, stepGeneration: 1 });
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    const promotedStep = await readStep(w.stepRun.id);
    expect(promotedStep).toMatchObject({ status: "running", executionGeneration: 1, iterationIndex: 1 });
    expect(promoted!.createdAt.getTime()).toBeLessThan(promotedStep.startedAt!.getTime());
    await ageFortyMinutes(promoted!.id, w.stepRun.id);

    const snapshot = await snapshotFor(w);
    // current/stepId as on main; the rework generation N is bound through the wake and the
    // freshness window, not through a `current` override.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: w.stepRun.id }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none",
        reasonCode: "running_with_queued_heartbeat" });
  });

  it("b: a queued run of an OLD generation stays a ghost (shadow.test.ts direct-row pattern)", async () => {
    const w = await seedStepWorld({ iterationIndex: 1, stepGeneration: 1 });
    // The rework already reset the step: generation 1 with a newer startedAt. The stale
    // queued row of the old generation was created before that reset, and its wake still
    // says generation 0 — a real insertion of such a wake is refused, so rows are direct.
    await database().update(workflowStepRuns).set({ status: "running", startedAt: at(10) })
      .where(eq(workflowStepRuns.id, w.stepRun.id));
    const [wake] = await database().insert(agentWakeupRequests).values({
      companyId: w.company.id, agentId: w.agent.id, issueId: w.issue.id, missionId: w.mission.id,
      workflowRunId: w.run.id, workflowStepRunId: w.stepRun.id, workflowExecutionGeneration: 0,
      ...CANON, requestedByActorId: `workflow:${w.definition.id}`, status: "queued",
      payload: { issueId: w.issue.id },
    }).returning();
    const [hb] = await database().insert(heartbeatRuns).values({
      companyId: w.company.id, agentId: w.agent.id, issueId: w.issue.id, invocationSource: "assignment",
      status: "queued", wakeupRequestId: wake!.id, createdAt: at(5),
    }).returning();
    await database().update(agentWakeupRequests).set({ runId: hb!.id }).where(eq(agentWakeupRequests.id, wake!.id));

    const snapshot = await snapshotFor(w);
    // Generation mismatch AND the 60s freshness window both fail for the old-generation row.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: hb!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w, at(26)))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a queued wake without a typed step stays bound only through the issue — ghost (verdict P1-1)", async () => {
    const w = await seedStepWorld();
    // The step is already running with no queued row of its own (direct start, the same
    // pattern as the old-generation test): only the probe admission exists below.
    await database().update(workflowStepRuns).set({ status: "running", startedAt: ago(40 * 60_000) })
      .where(eq(workflowStepRuns.id, w.stepRun.id));
    // Real insertion path: a wake with a NULL generation needs only an invokable agent
    // (heartbeat-workflow-wake.ts), so a step-less wake is a legal real row; the promotion
    // then creates a queued heartbeat bound only through the row's issueId.
    const wake = await insertQueuedStepWake(w, {
      workflowStepRunId: null, workflowExecutionGeneration: null,
      payload: { issueId: w.issue.id, mutation: "workflow_resume", workflowRunId: w.run.id },
    });
    expect(wake).toMatchObject({ status: "queued", runId: null, workflowStepRunId: null, workflowExecutionGeneration: null });
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", issueId: w.issue.id,
      workflowStepRunId: null, workflowExecutionGeneration: null, wakeupRequestId: wake.id });

    const snapshot = await snapshotFor(w);
    // current true / stepId set are main's own values (createdAt is after the step start,
    // so the clock rule passes and the issue fallback resolves the step). The fork treated
    // that row as the step's own queued run; awaitingStartStepId is null because the wake
    // names no typed step — the issue fallback must not manufacture an awaiting admission.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a queued row whose wake names another step than the row's issue does not exempt the issue's step (verdict P1-1)", async () => {
    const w = await seedStepWorld();
    await database().update(workflowStepRuns).set({ status: "running", startedAt: ago(40 * 60_000) })
      .where(eq(workflowStepRuns.id, w.stepRun.id));
    // The real insertion path refuses such a wake (heartbeat-workflow-wake validates
    // step.issueId === wake.issueId), so rows are direct — the reader must still not bind
    // the row to the issue's step when the wake names a different (here: unresolvable,
    // e.g. stale or foreign) step: the issue fallback must not answer for another step.
    const [wake] = await database().insert(agentWakeupRequests).values({
      companyId: w.company.id, agentId: w.agent.id, issueId: w.issue.id, missionId: w.mission.id,
      workflowRunId: w.run.id, workflowStepRunId: randomUUID(), workflowExecutionGeneration: w.stepRun.executionGeneration,
      ...CANON, requestedByActorId: `workflow:${w.definition.id}`, status: "queued",
      payload: { issueId: w.issue.id },
    }).returning();
    const [hb] = await database().insert(heartbeatRuns).values({
      companyId: w.company.id, agentId: w.agent.id, issueId: w.issue.id, invocationSource: "assignment",
      status: "queued", wakeupRequestId: wake!.id, createdAt: new Date(),
    }).returning();
    await database().update(agentWakeupRequests).set({ runId: hb!.id }).where(eq(agentWakeupRequests.id, wake!.id));

    const snapshot = await snapshotFor(w);
    // current true / stepId = the issue's step are main's own values (issue fallback).
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: hb!.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a legacy rework reset (finalization V1 off) leaves the superseded queued row behind — the step is still a ghost (verdict P1-2)", async () => {
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    // Attempt 0's real queued row: own typed columns NULL, the wake carries them.
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real legacy rework (the fixture DB keeps finalization V1 off): the reset advances
    // iterationIndex without advancing executionGeneration and clears startedAt
    // (step-reset.ts else branch). Under the interim wake-binding exception the old row
    // stayed current because wake generation === step generation regardless of createdAt.
    await resetStepRunForRework({ db: database(), companyId: w.company.id, stepRun: await readStep(w.stepRun.id) });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending",
      executionGeneration: w.stepRun.executionGeneration, iterationIndex: 1, startedAt: null });
    // The new attempt starts through the same single writer a promoted rework wake uses
    // (markPromotedWorkflowStepRunning, the promotion transaction's step writer); the legacy
    // gap under test is that its queued admission never became a second heartbeat row.
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id,
      workflowExecutionGeneration: w.stepRun.executionGeneration, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: w.stepRun.executionGeneration });
    // Production shape: the superseded row was created long before the present start (hours
    // on the live server; 40 minutes here, far beyond the 60s clock tolerance). The step has
    // been running for 30 minutes, past the orphan window.
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: ago(40 * 60_000) }).where(eq(heartbeatRuns.id, promoted!.id));

    const snapshot = await snapshotFor(w);
    // current false is main's value (createdAt < the new startedAt, generation !== 0);
    // awaitingStartStepId is null because the row predates the present start's window.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a paused agent's queued run is a ghost, and stops being one when the agent resumes (verdict P1-3)", async () => {
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    const promotedStep = await readStep(w.stepRun.id);
    expect(promoted!.createdAt.getTime()).toBeLessThan(promotedStep.startedAt!.getTime());
    await ageFortyMinutes(promoted!.id, w.stepRun.id);

    // Auto-reauth pause updates only the agent row (heartbeat.ts) and the queued run stays
    // behind; heartbeat-queued-stale-recovery skips paused agents and the queue claim
    // refuses them, so the wait has no 900s recovery bound while paused — the ghost must
    // surface. awaitingStartStepId follows the startable-agent set of
    // startNextQueuedRunForAgent (paused/terminated/pending_approval).
    await database().update(agents).set({ status: "paused" }).where(eq(agents.id, w.agent.id));
    let snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });

    // After the agent resumes, the same 40-minute queued wait is legitimate again.
    await database().update(agents).set({ status: "active" }).where(eq(agents.id, w.agent.id));
    snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      awaitingStartStepId: w.stepRun.id }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none",
        reasonCode: "running_with_queued_heartbeat" });
  });

  it("c: a row-less queued wake exempts the step only while it awaits the present start (rework 1 item 3)", async () => {
    const w = await seedStepWorld();
    // The step re-started 30 minutes ago with no queued row of its own; a legacy rework
    // keeps the generation, so a wake typed for the same generation can predate the new
    // start. Real typed wake (insertWorkflowWakeRequest validates generation and issue),
    // requested 10 minutes before the present start, with no heartbeat row yet.
    await database().update(workflowStepRuns).set({ status: "running", startedAt: RUNNING_30MIN })
      .where(eq(workflowStepRuns.id, w.stepRun.id));
    const stale = await insertQueuedStepWake(w, { requestedAt: new Date(RUNNING_30MIN.getTime() - 10 * 60_000) });
    let snapshot = await snapshotFor(w);
    // current true / typed stepId are main's own push values for row-less wakes; the
    // admission predates the present start by more than the clock tolerance.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: stale.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });

    // The same wake requested after the present start IS the step's own admission awaiting
    // start (agent busy at wake time, run not yet promoted) — no ghost. The wake's own
    // agent (active here) is the one whose startability counts.
    const fresh = await insertQueuedStepWake(w, { requestedAt: new Date() });
    snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: fresh.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: w.stepRun.id }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none",
        reasonCode: "running_with_queued_heartbeat" });
  });
});
