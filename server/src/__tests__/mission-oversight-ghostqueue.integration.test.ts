// S1-48: a step whose run is waiting in the queue is not a ghost.
//
// The proof runs the REAL promotion path (promoteQueuedWakeupRequest through the queue
// deps) so the queued heartbeat row has the exact production shape:
//   - the row's own typed step columns (workflow_step_run_id, workflow_execution_generation)
//     are NULL — insertQueuedHeartbeat fills neither;
//   - the wake request that created the row carries the typed step identity;
//   - created_at is the transaction-start now() of the promotion transaction, a few ms
//     before the step's JS-clock startedAt (same transaction, later clock read).
// A cadence-only change cannot make such rows current: RED for (a)/(b) was recorded with
// only the cadence rule changed, and the reader binding below is what fixes the real case
// (advisor-g1-ghostqueue-r1 memo ③). The liveness-lane world() fixture is deliberately not
// reused: its createdAt >= startedAt rows would pass without the binding (false GREEN).
import { and, eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, heartbeatRuns, workflowStepRuns, workflowTransitionEvents } from "@paperwork/db";
import {
  CANON, database, insertQueuedStepWake, queueDeps, readStep, seedStepWorld, type StepWorld,
} from "./helpers/promoted-step-fixture.js";
import { promoteQueuedWakeupRequest as promoteViaQueue } from "../services/heartbeat-followup-queue.js";
import { evaluateMissionOversightForMission, readMissionCadenceSnapshot } from "../services/mission-oversight-shadow.js";
import { createMissionOversightLivenessLane } from "../services/mission-oversight-liveness-lane.js";

vi.setConfig({ testTimeout: 30_000 });

const WAITED_MS = 40 * 60_000;
const at = (minute: number) => new Date(Date.UTC(2026, 9, 14, 0, minute));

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

    const snapshot = (await readMissionCadenceSnapshot(database(), w.company.id, w.mission.id))!;
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: true, stepId: w.stepRun.id, waiting: false }));
    expect(await evaluateMissionOversightForMission(database(), w.company.id, w.mission.id, new Date()))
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

    const snapshot = (await readMissionCadenceSnapshot(database(), w.company.id, w.mission.id))!;
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: promoted!.id, status: "queued",
      current: true, stepId: w.stepRun.id }));
    expect(await evaluateMissionOversightForMission(database(), w.company.id, w.mission.id, new Date()))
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

    const snapshot = (await readMissionCadenceSnapshot(database(), w.company.id, w.mission.id))!;
    expect(snapshot.heartbeats).toContainEqual(expect.objectContaining({ id: hb!.id, status: "queued",
      current: false, stepId: w.stepRun.id }));
    expect(await evaluateMissionOversightForMission(database(), w.company.id, w.mission.id, at(26)))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
        ghostEntities: [{ kind: "step", id: w.stepRun.id }] });
  });
});
