// S1-48 (rework 1 + rework 2): a step whose run is waiting in the queue is not a ghost —
// but only an admission that is awaiting THIS step's present start counts.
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
// Rework 2 (verdict fk_b0fd4d316e62): the 60s freshness rule cannot separate a superseded
// legacy same-generation row from the present admission when the rework/retry is fast, so
// awaitingStartStepId is set only while heartbeat finalization V1 is enabled for the
// database — the only configuration in which a rework/retry advances executionGeneration.
// With V1 off the field is null for every row and every verdict equals main 5ef4b97bd's;
// the flag is toggled through the real instanceSettings row, never by mocking the reader.
// Rework 5 (Option B, advisor-g3-1713-r2/r3): the flag is switchable at runtime, and a
// slack-carrying step (generation 2, iterationIndex 0, retryCount 0 — production writers
// bump executionGeneration without the restart counters) reworked while V1 was off still
// passes rework 3's generation accounting after the switch, so the pre-switch
// same-generation row hid a real ghost on rework 3. The switch is now recorded AS DATA:
// updateExperimental mints an internal heartbeatFinalizationV1EnabledAt anchor at the
// off→on transition (never in the public API response, never mutating a step row), and
// the reader rejects admissions created before that anchor — a missing anchor fails
// closed to main's ghost. The last three tests prove exactly those three directions.
// The liveness-lane world() fixture is deliberately not reused: its hand-written rows would
// prove neither the production clock order nor the wake binding.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, heartbeatRuns, instanceSettings, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import {
  CANON, database, insertQueuedStepWake, queueDeps, readStep, seedStepWorld, type StepWorld,
} from "./helpers/promoted-step-fixture.js";
import { promoteQueuedWakeupRequest as promoteViaQueue } from "../services/heartbeat-followup-queue.js";
import { markPromotedWorkflowStepRunning } from "../services/heartbeat-followup-step-promotion.js";
import { resetStepRunForRework } from "../services/workflow/control-flow/step-reset.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";
import { markRetryDispatching } from "../services/workflow/retry-dispatch-state.js";
import { evaluateMissionOversightForMission, readMissionCadenceSnapshot } from "../services/mission-oversight-shadow.js";
import { instanceSettingsService } from "../services/instance-settings.js";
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

/** [S1-48 rework 2] Toggle finalization V1 through the real instanceSettings row — the
 * same row the flag's own read path selects (heartbeat-finalization/flag.ts). The reader
 * is never mocked: the flag is flipped only through the settings path production uses.
 * [S1-48 rework 5 — Option B] A raw DB write cannot run the production transition, so it
 * must also write the switch anchor the reader now requires: enabled defaults to an hour
 * BEFORE the freshly-created admissions of the V1-on worlds (exactly the post-switch
 * eligibility those tests assert), or an explicit value when a test models a specific
 * switch time. Disabled clears the anchor, like the production writer. */
const setFinalizationV1 = async (enabled: boolean, enabledAt?: string) => {
  const experimental: Record<string, unknown> = { enableHeartbeatFinalizationV1: enabled };
  if (enabled) experimental.heartbeatFinalizationV1EnabledAt = enabledAt ?? new Date(Date.now() - 3_600_000).toISOString();
  await database().update(instanceSettings).set({ experimental });
};
const verdictFor = (w: StepWorld, now: Date = new Date()) =>
  evaluateMissionOversightForMission(database(), w.company.id, w.mission.id, now);

describe("S1-48 a queued run of the running step is not a ghost (embedded PostgreSQL)", () => {
  it("a: the real queued run of a running step keeps RUNNING/none after 40 minutes and the lane sends no wake", async () => {
    // Rework 2: the green cases run with finalization V1 on — the awaiting-start proof
    // needs the generation to separate admissions, and a legacy rework/retry advances it
    // only under V1. The V1-off direction of this same scenario is this file's last test.
    await setFinalizationV1(true);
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
    // Rework 2: same V1-on requirement as (a). Rework 3: the world must satisfy the
    // generation accounting the reader now proves (generation >= iterationIndex +
    // retryCount): a rework generation arises from one V1 rework — generation 0→1 and
    // iterationIndex 0→1 together, retryCount still 0. The fixture's default retryCount 1
    // would leave the generation behind the counters (1 < 1+1) without any legacy restart
    // — exactly the undecidable world rework 3 rejects by design, so it is pinned to 0.
    await setFinalizationV1(true);
    const w = await seedStepWorld({ iterationIndex: 1, stepGeneration: 1, retryCount: 0 });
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
    // Rework 2: set explicitly — neighbouring tests flip the shared fixture row.
    await setFinalizationV1(false);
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
    // Rework 2: V1 on so the resume direction can set awaitingStartStepId at all.
    await setFinalizationV1(true);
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
    // Rework 2: V1 on for the fresh-wake direction (awaitingStartStepId set).
    await setFinalizationV1(true);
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

  it("c: a rapid legacy rework (finalization V1 off) with the superseded row inside the 60s window is still a ghost (rework 2, verdict P1)", async () => {
    // fk_b0fd4d316e62: with finalization V1 off a rework/retry does not advance
    // executionGeneration, so neither the generation nor the 60s clock can tell the
    // superseded row from the present admission — the old row created 1 s before the new
    // start suppressed the ghost on d7f2f6982. With V1 off the awaiting-start proof must
    // be inert, making the verdict exactly main 5ef4b97bd's.
    await setFinalizationV1(false);
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real legacy rework (V1 off): iterationIndex advances, generation and startedAt reset.
    await resetStepRunForRework({ db: database(), companyId: w.company.id, stepRun: await readStep(w.stepRun.id) });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending",
      executionGeneration: w.stepRun.executionGeneration, iterationIndex: 1, startedAt: null });
    // The new attempt starts through the same single step writer the promotion uses.
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id,
      workflowExecutionGeneration: w.stepRun.executionGeneration, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: w.stepRun.executionGeneration });
    // Rapid rework: the superseded row was created 1 s before the present start — inside
    // the 60s tolerance, so only the V1 gate can reject it. The step has run 30 minutes.
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: new Date(RUNNING_30MIN.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, promoted!.id));

    const snapshot = await snapshotFor(w);
    // current false is main's value (createdAt < the new startedAt); with V1 off
    // awaitingStartStepId is null for every row, so the verdict is exactly main's.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: the same rapid rework with finalization V1 on advances the generation — the superseded row is a ghost (rework 2)", async () => {
    // With V1 on the rework reset advances executionGeneration (3→4 here), so the old
    // row's wake generation no longer matches the step: rework 1's generation check
    // rejects the superseded row even inside the 60s window. On the live server all 59
    // reworked/retried steps of the last 7 days have an advanced generation.
    await setFinalizationV1(true);
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real V1 rework: generation CAS advances, delegations supersede, authority transition
    // appends, and startedAt clears.
    await resetStepRunForRework({ db: database(), companyId: w.company.id, stepRun: await readStep(w.stepRun.id) });
    const reworked = await readStep(w.stepRun.id);
    expect(reworked).toMatchObject({ status: "pending", executionGeneration: w.stepRun.executionGeneration + 1,
      iterationIndex: 1, startedAt: null });
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id,
      workflowExecutionGeneration: reworked.executionGeneration, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: reworked.executionGeneration });
    // Same rapid timing as the V1-off probe: old row 1 s before the new start, step
    // running 30 minutes. Only the advanced generation rejects the row now.
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: new Date(RUNNING_30MIN.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, promoted!.id));

    const snapshot = await snapshotFor(w);
    // The old row's wake generation (w.stepRun.executionGeneration) mismatches the step's
    // advanced generation: awaitingStartStepId is null and the step is a ghost.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: with finalization V1 off the real queued run of (a) is a ghost exactly as on main (rework 2)", async () => {
    // The awaiting-start proof needs the generation to separate admissions, which a legacy
    // rework/retry advances only under finalization V1. With V1 off the field is null for
    // every row, so the (a) scenario returns main 5ef4b97bd's verdict: a liveness ghost
    // after the orphan window. The V1-on direction of this scenario is the `a:` test above.
    await setFinalizationV1(false);
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    const promotedStep = await readStep(w.stepRun.id);
    expect(promoted!.createdAt.getTime()).toBeLessThan(promotedStep.startedAt!.getTime());
    await ageFortyMinutes(promoted!.id, w.stepRun.id);

    const snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a legacy rework (finalization V1 off) then the runtime switch to V1 on does not let the old row hide the ghost (rework 3, advisor g3)", async () => {
    // advisor-g3-1713: finalization V1 is switchable at runtime (UI/API). A step reworked
    // while V1 was off keeps its old generation, so after the switch the same-generation
    // queued row inside the 60s window passed rework 2's V1 gate and hid a real ghost on
    // 9c3a493d1. Rework 3 adds the generation accounting: every rework/retry with V1 on
    // advances the generation by exactly one together with iterationIndex/retryCount, so
    // generation < iterationIndex + retryCount proves at least one restart happened
    // without a new generation — the row cannot be told apart from a superseded one, and
    // the verdict falls back to main's ghost.
    await setFinalizationV1(false);
    // Tight world (generation 1 == iterationIndex 1 + retryCount 0: one V1 rework). With the
    // fixture default retryCount 1 the generation would already lag the counters without
    // any legacy restart and the new condition would fire for the wrong reason.
    const w = await seedStepWorld({ stepGeneration: 1, iterationIndex: 1, retryCount: 0 });
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real legacy rework (V1 off at restart time): iterationIndex advances, the generation
    // and startedAt do not.
    await resetStepRunForRework({ db: database(), companyId: w.company.id, stepRun: await readStep(w.stepRun.id) });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending",
      executionGeneration: 1, iterationIndex: 2, startedAt: null });
    // The new attempt starts through the same single step writer the promotion uses.
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id, workflowExecutionGeneration: 1, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: 1 });
    // Same rapid timing as rework 2's probes: the old row was created 1 s before the
    // present start (inside the 60s tolerance), the step has run 30 minutes. Then the
    // runtime switch: V1 is ON at read time.
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: new Date(RUNNING_30MIN.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, promoted!.id));
    await setFinalizationV1(true);

    const snapshot = await snapshotFor(w);
    // V1 is on and the wake generation equals the step generation, so rework 2's gate
    // alone accepts the row (the RED state on 9c3a493d1); generation 1 <
    // iterationIndex 2 + retryCount 0 is what must reject it now.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a legacy retry (finalization V1 off) then the same runtime V1 switch keeps the ghost visible (rework 3)", async () => {
    // The retry direction of the same advisor-g3 finding, through the real retry writer:
    // scheduleWorkflowStepRetry with V1 off raises retryCount without advancing the
    // generation; markRetryDispatching (waiting → dispatching) and the promotion's own step
    // writer then start the new attempt. The runtime switch to V1 on cannot give the old
    // row a generation the restart never wrote.
    await setFinalizationV1(false);
    // Tight world (one V1 rework: generation 1, iterationIndex 1, retryCount 0) with the
    // step failed — the retry writer's required entry state.
    const w = await seedStepWorld({ stepStatus: "failed", stepGeneration: 1, iterationIndex: 1, retryCount: 0 });
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real legacy retry: retryCount 0→1, the generation stays 1 (V1 off), the step becomes
    // pending with the scheduler's retry metadata.
    const retry = await scheduleWorkflowStepRetry(database(), {
      companyId: w.company.id, workflowRunId: w.run.id, stepRunId: w.stepRun.id,
      retryNumber: 1, maxRetries: 3, delaySeconds: 0,
      observedStatus: "failed", observedRetryCount: 0, observedCompletedAt: null,
      observedLastDispatchRequestId: null, observedMetadataSnapshot: w.stepRun.metadata,
      observedExecutionGeneration: 1,
    });
    expect(retry).toMatchObject({ result: "scheduled", retryNumber: 1 });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending", executionGeneration: 1, retryCount: 1 });
    // Real resumption: waiting → dispatching (the reader and the promotion CAS treat only
    // 'waiting' as blocked), then the promotion's single step writer starts the new attempt.
    expect(await markRetryDispatching(database(), { stepRunId: w.stepRun.id, workflowRunId: w.run.id,
      expectedRetryNumber: 1, observedRetryCount: 1, requiredStatus: "pending" })).toBe(true);
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id, workflowExecutionGeneration: 1, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: 1, retryCount: 1 });
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: new Date(RUNNING_30MIN.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, promoted!.id));
    await setFinalizationV1(true);

    const snapshot = await snapshotFor(w);
    // V1 on, wake generation 1 === step generation 1: rework 2's gate alone accepts the
    // row (the RED state on 9c3a493d1); generation 1 < iterationIndex 1 + retryCount 1 is
    // what must reject it now (the legacy retry never wrote its generation).
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a slack-carrying legacy rework then the runtime V1 switch cannot hide the ghost — the anchor rejects the pre-switch row (rework 5, Option B)", async () => {
    // advisor-g3-1713-r2: rework 3's generation accounting cannot reject a slack-carrying
    // step — five production writers bump executionGeneration without the restart
    // counters, so generation 2 with iterationIndex 0 + retryCount 0 already exceeds the
    // accounting, and after the legacy rework (2 >= 1 + 0) every rework-3 check still
    // accepts the same-generation queued row inside the 60s window (the RED state on
    // 571abb042). Option B records the switch AS DATA: the real writer mints
    // heartbeatFinalizationV1EnabledAt at the off→on transition, and an admission created
    // BEFORE that timestamp is pre-switch — with zero mutation of any step row.
    await setFinalizationV1(false);
    // Slack-carrying world: generation 2, iterationIndex 0, retryCount 0.
    const w = await seedStepWorld({ stepGeneration: 2, iterationIndex: 0, retryCount: 0 });
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    // Attempt 0's real queued row: own typed columns NULL, the wake carries generation 2.
    expect(promoted).toMatchObject({ status: "queued", workflowStepRunId: null, workflowExecutionGeneration: null });
    // Real legacy rework (V1 off at restart time): iterationIndex 0→1, generation stays 2.
    await resetStepRunForRework({ db: database(), companyId: w.company.id, stepRun: await readStep(w.stepRun.id) });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "pending",
      executionGeneration: 2, iterationIndex: 1, startedAt: null });
    // The new attempt starts through the same single step writer a promoted rework wake uses.
    await markPromotedWorkflowStepRunning(database(), { companyId: w.company.id, issueId: w.issue.id,
      runId: w.run.id, stepRunId: w.stepRun.id, workflowExecutionGeneration: 2, now: new Date() });
    expect(await readStep(w.stepRun.id)).toMatchObject({ status: "running", executionGeneration: 2 });
    // Same rapid timing as rework 3's probes: the superseded row was created 1 s before
    // the present start (inside the 60s tolerance), the step has run 30 minutes. From here
    // generation, accounting and freshness all accept the row — only the anchor can reject.
    await database().update(workflowStepRuns).set({ startedAt: RUNNING_30MIN }).where(eq(workflowStepRuns.id, w.stepRun.id));
    await database().update(heartbeatRuns).set({ createdAt: new Date(RUNNING_30MIN.getTime() - 1_000) })
      .where(eq(heartbeatRuns.id, promoted!.id));
    // The runtime switch through the REAL writer: the false→true transition mints the
    // anchor NOW — after the pre-switch admission above — and mutates no step row.
    const switched = await instanceSettingsService(database()).updateExperimental({ enableHeartbeatFinalizationV1: true });
    expect(await readStep(w.stepRun.id))
      .toMatchObject({ status: "running", executionGeneration: 2, iterationIndex: 1, retryCount: 0 });
    const [stored] = await database().select().from(instanceSettings);
    expect(typeof stored?.experimental.heartbeatFinalizationV1EnabledAt).toBe("string");
    // The internal anchor never leaks through the public settings response.
    expect(switched.experimental).not.toHaveProperty("heartbeatFinalizationV1EnabledAt");

    const snapshot = await snapshotFor(w);
    // The row predates the anchor (created 30 minutes before the switch): pre-switch
    // admissions never gain the post-switch exemption. On 571abb042 (no anchor) this same
    // snapshot exempted the row and suppressed the ghost.
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });

  it("c: a post-switch admission is exempt while true→true and unrelated PATCHes preserve the anchor (rework 5, Option B)", async () => {
    await setFinalizationV1(false);
    const w = await seedStepWorld();
    // Default world (generation 3 >= iterationIndex 0 + retryCount 1) running 40 minutes.
    await database().update(workflowStepRuns).set({ status: "running", startedAt: ago(40 * 60_000) })
      .where(eq(workflowStepRuns.id, w.stepRun.id));
    // The real writer mints the anchor at the off→on transition.
    await instanceSettingsService(database()).updateExperimental({ enableHeartbeatFinalizationV1: true });
    const [afterSwitch] = await database().select().from(instanceSettings);
    const enabledAt = afterSwitch?.experimental.heartbeatFinalizationV1EnabledAt;
    expect(typeof enabledAt).toBe("string");
    // A fresh admission created AFTER the anchor: the row-less queued wake of the running
    // step, requested now. The in-flight step is exempt — not a ghost.
    const fresh = await insertQueuedStepWake(w, { requestedAt: new Date() });
    let snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: fresh.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: w.stepRun.id }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none",
        reasonCode: "running_with_queued_heartbeat" });

    // true→true and an unrelated PATCH must preserve the exact same anchor: a forward
    // reset would silently un-exempt legitimate post-switch admissions.
    await instanceSettingsService(database()).updateExperimental({ enableHeartbeatFinalizationV1: true });
    await instanceSettingsService(database()).updateExperimental({ enableIsolatedWorkspaces: true });
    const [afterPatches] = await database().select().from(instanceSettings);
    expect(afterPatches?.experimental.heartbeatFinalizationV1EnabledAt).toBe(enabledAt);
    // The same post-switch admission stays exempt after the PATCHes.
    snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: fresh.id, status: "queued",
      current: true, stepId: w.stepRun.id, awaitingStartStepId: w.stepRun.id }));
  });

  it("c: finalization V1 true without a stored anchor fails closed — the queued run is a ghost (rework 5, Option B)", async () => {
    // Pre-upgrade `true` (or a direct DB edit) carries no heartbeatFinalizationV1EnabledAt:
    // the raw write below deliberately bypasses the production transition. The reader
    // cannot prove ANY admission is post-switch, so the awaiting-start proof fails closed
    // to main 5ef4b97bd's ghost behavior — exactly the (a) scenario without the anchor.
    await database().update(instanceSettings).set({ experimental: { enableHeartbeatFinalizationV1: true } });
    const w = await seedStepWorld();
    const wake = await insertQueuedStepWake(w);
    const promoted = await promoteViaQueue(queueDeps(), w.agent, wake.id);
    const promotedStep = await readStep(w.stepRun.id);
    expect(promoted!.createdAt.getTime()).toBeLessThan(promotedStep.startedAt!.getTime());
    await ageFortyMinutes(promoted!.id, w.stepRun.id);

    const snapshot = await snapshotFor(w);
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: false, stepId: w.stepRun.id, awaitingStartStepId: null }));
    expect(await verdictFor(w))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        reasonCode: "heartbeat_stale_while_running", ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });
});
