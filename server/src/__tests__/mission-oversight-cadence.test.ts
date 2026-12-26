import { describe, expect, it } from "vitest";
import type { CadenceSnapshot } from "../services/mission-oversight-cadence.js";
// Keep the named RED assertions runnable before the production module exists.
const { evaluateMissionOversightCadence } = await import("../services/mission-oversight-cadence.js")
  .catch((error: unknown) => ({ evaluateMissionOversightCadence: (_s: CadenceSnapshot, _now: Date): never => { throw error; } }));

const at = (minutes: number) => new Date(Date.UTC(2026, 9, 14, 0, minutes));
function snapshot(): CadenceSnapshot {
  return {
    mission: { id: "mission", companyId: "company", status: "active", createdAt: at(0) },
    runs: [], steps: [], heartbeats: [], events: [], waits: [],
  };
}
function running(valid = true): CadenceSnapshot {
  const s = snapshot();
  s.runs.push({ id: "run", status: "running", version: 4, createdAt: at(0), startedAt: at(0), completedAt: null, current: true });
  s.heartbeats.push({ id: "hb", status: "running", observedAt: at(valid ? 25 : 1), startedAt: at(0), finishedAt: null,
    allowedIntervalMs: 5 * 60_000, stepId: null, current: true });
  return s;
}
const event = (id: string, minute: number, type: string, layer = "workflow_sync", fromStatus: string | null = null, toStatus: string | null = null) =>
  ({ id, at: at(minute), type, layer, fromStatus, toStatus });

describe("mission oversight shadow policy", () => {
  it("failureEntities list exactly the current failing entities in deterministic order", () => {
    const s = running();
    s.runs = ["z", "a", "old"].map((id) => ({ ...s.runs[0], id, status: "failed", current: id !== "old" }));
    s.steps = ["failed", "timed_out", "recovery_pending", "blocked", "waiting", "old", "completed"].map((status, i) => ({
      id: `step-${i}`, status: ["waiting", "old"].includes(status) ? "blocked" : status, version: i + 2,
      generation: 3, retryCount: 0, iterationIndex: 0, current: status !== "old", waiting: status === "waiting",
      startedAt: at(0), completedAt: at(1), readySince: null }));
    s.heartbeats = ["z", "a", "old", "live"].map((id) => ({ ...s.heartbeats[0], id,
      status: id === "live" ? "running" : "timed_out", current: id !== "old" }));
    const expected = [
      { kind: "heartbeat", id: "a", status: "timed_out", version: null },
      { kind: "heartbeat", id: "z", status: "timed_out", version: null },
      { kind: "run", id: "a", status: "failed", version: 4 },
      { kind: "run", id: "z", status: "failed", version: 4 },
      ...["failed", "timed_out", "recovery_pending", "blocked"].map((status, i) =>
        ({ kind: "step", id: `step-${i}`, status, version: i + 2 })),
    ];
    const before = structuredClone(s);
    expect(evaluateMissionOversightCadence(s, at(26)).failureEntities).toEqual(expected);
    expect(s).toEqual(before);
    expect(evaluateMissionOversightCadence({ ...s, runs: [...s.runs].reverse(), steps: [...s.steps].reverse(),
      heartbeats: [...s.heartbeats].reverse() }, at(26)).failureEntities).toEqual(expected);
  });

  it("failureEntities version tracks step retry transition version for coalescing", () => {
    const s = snapshot();
    s.steps.push({ id: "step", status: "failed", version: 2, generation: 3, retryCount: 0, iterationIndex: 0,
      startedAt: at(0), completedAt: at(1), readySince: null, current: true });
    expect(evaluateMissionOversightCadence(s, at(2)).failureEntities).toEqual([
      { kind: "step", id: "step", status: "failed", version: 2 }]);
    s.steps[0] = { ...s.steps[0], version: 4, retryCount: 1, generation: 5 };
    expect(evaluateMissionOversightCadence(s, at(3)).failureEntities).toEqual([
      { kind: "step", id: "step", status: "failed", version: 4 }]);
  });

  it("non-failure verdicts carry no failureEntities", () => {
    const ready = snapshot(), waiting = snapshot();
    ready.heartbeats = [{ ...running().heartbeats[0], status: "queued" }];
    waiting.waits = [{ id: "approval", kind: "approval", until: null, satisfiedAt: null }];
    for (const [s, state] of [[running(), "RUNNING"], [ready, "READY_NOT_STARTED"],
      [waiting, "WAITING_EXPLICIT"], [snapshot(), "IDLE_QUIET"]] as const) {
      const verdict = evaluateMissionOversightCadence(s, at(26));
      expect(verdict.state).toBe(state);
      expect(verdict).not.toHaveProperty("failureEntities");
    }
  });

  it("C1a: a 26-minute normal build with a fresh heartbeat remains RUNNING without oversight", () => {
    const verdict = evaluateMissionOversightCadence(running(), at(26));
    expect(verdict).toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none" });
    expect(verdict.computedTimestamps.last_progress_at).toBe(at(0).toISOString());
    expect(verdict.computedTimestamps.oldest_running_heartbeat_at).toBe(at(25).toISOString());
  });

  it("C1b: a current failed step requests immediate failure oversight", () => {
    const s = snapshot();
    s.steps.push({ id: "step", status: "failed", version: 2, generation: 3, retryCount: 0, iterationIndex: 0,
      startedAt: at(0), completedAt: at(1), readySince: null, current: true });
    expect(evaluateMissionOversightCadence(s, at(1))).toMatchObject({ state: "FAILURE_OR_RECOVERY_NEEDED",
      wouldTrigger: true, triggerKind: "immediate_failure", reasonCode: "failure_event_present" });
  });

  it("C1c: desigma failure history followed only by 30/60-minute review noise stays idle", () => {
    const s = snapshot();
    s.events = [event("failure", 1, "workflow_step_status_transition", "workflow_sync", "running", "failed"),
      event("review1", 31, "mission_owner_periodic_review_wake", "mission_owner_recovery"),
      event("review2", 61, "mission_owner_periodic_review_wake", "mission_owner_recovery")];
    const verdict = evaluateMissionOversightCadence(s, at(62));
    expect(verdict).toMatchObject({ state: "IDLE_QUIET", wouldTrigger: true, triggerKind: "stall_idle",
      reasonCode: "no_progress_5m_with_no_running_work" });
    expect(verdict.computedTimestamps).toMatchObject({ last_progress_at: at(1).toISOString(),
      last_event_at: at(61).toISOString(), last_observed_at: at(61).toISOString() });
  });

  it("C1d: a recorded running heartbeat outside its allowed interval is a ghost candidate", () => {
    expect(evaluateMissionOversightCadence(running(false), at(26))).toMatchObject({ state: "RUNNING",
      wouldTrigger: true, triggerKind: "liveness_ghost", reasonCode: "heartbeat_stale_while_running" });
  });

  it("C1e: actual workflowRetry backoff waits until its nextEligibleAt recheck", () => {
    const s = snapshot();
    s.waits.push({ id: "retry:step", kind: "retry_backoff", until: at(10), satisfiedAt: null });
    expect(evaluateMissionOversightCadence(s, at(9))).toMatchObject({ state: "WAITING_EXPLICIT", wouldTrigger: false });
    expect(evaluateMissionOversightCadence(s, at(10))).toMatchObject({ state: "WAITING_EXPLICIT",
      wouldTrigger: true, triggerKind: "wait_overdue" });
  });

  it("tracks ready-state age separately from unrelated progress and observation events", () => {
    const s = snapshot();
    s.steps.push({ id: "ready", status: "pending", version: 0, generation: 0, retryCount: 0, iterationIndex: 0,
      startedAt: null, completedAt: null, readySince: at(5), current: true });
    s.events = [event("review", 9, "owner_diagnosis", "mission_owner_recovery")];
    expect(evaluateMissionOversightCadence(s, at(9))).toMatchObject({ state: "READY_NOT_STARTED", wouldTrigger: false });
    expect(evaluateMissionOversightCadence(s, at(10))).toMatchObject({ state: "READY_NOT_STARTED", triggerKind: "ready_not_started" });
  });

  it.each(["completed", "cancelled"])("normal %s termination never triggers immediate failure", (status) => {
    const s = snapshot();
    s.runs.push({ id: "run", status, version: 0, current: true, createdAt: at(0), startedAt: at(0), completedAt: at(2) });
    expect(evaluateMissionOversightCadence(s, at(3))).toMatchObject({ state: "IDLE_QUIET", wouldTrigger: false });
  });

  it("ignores superseded failure states but retains their historical transition as progress", () => {
    const s = snapshot();
    s.runs.push({ id: "old", status: "failed", version: 1, current: false, createdAt: at(0), startedAt: at(0), completedAt: at(2) });
    expect(evaluateMissionOversightCadence(s, at(10))).toMatchObject({ state: "IDLE_QUIET", triggerKind: "stall_idle" });
    expect(evaluateMissionOversightCadence(s, at(10)).computedTimestamps.last_progress_at).toBe(at(2).toISOString());
  });

  it("a workflow container marked running with no executing heartbeat is not live work", () => {
    const s = snapshot();
    s.runs = running().runs;
    expect(evaluateMissionOversightCadence(s, at(10))).toMatchObject({ state: "IDLE_QUIET", triggerKind: "stall_idle" });
  });

  it("running step without any matching heartbeat is a ghost, not a blanket exemption", () => {
    const s = snapshot();
    s.steps.push({ id: "step", status: "running", version: 1, generation: 2, retryCount: 0, iterationIndex: 0,
      startedAt: at(0), completedAt: null, readySince: null, current: true });
    expect(evaluateMissionOversightCadence(s, at(26))).toMatchObject({ state: "RUNNING", triggerKind: "liveness_ghost" });
  });

  // S1-42: a tool step that has just started has no heartbeat yet by construction
  // (tool heartbeats exist only for tools with a progress policy), so an orphaned
  // step is one that has been running without a live heartbeat for WINDOW_MS.
  const youngOrphanWorld = (startedAgoMs: number | null): CadenceSnapshot => {
    const s = snapshot();
    const now = at(10);
    s.runs.push({ id: "run", status: "running", version: 1, createdAt: at(0), startedAt: at(0), completedAt: null, current: true });
    s.steps.push({ id: "step", status: "running", version: 1, generation: 2, retryCount: 0, iterationIndex: 0,
      startedAt: startedAgoMs === null ? null : new Date(now.getTime() - startedAgoMs), completedAt: null,
      readySince: null, current: true });
    return s;
  };

  it("S1-42: a young running step without a heartbeat is not a ghost before the 5-minute orphan window", () => {
    const now = at(10);
    for (const startedAgoMs of [4_000, 5 * 60_000 - 1_000]) {
      expect(evaluateMissionOversightCadence(youngOrphanWorld(startedAgoMs), now))
        .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none" });
    }
    // The young step is not a ghost entity while the grace window applies.
    expect(evaluateMissionOversightCadence(youngOrphanWorld(4_000), now)).not.toHaveProperty("ghostEntities");
  });

  it("S1-42: the orphan grace ends exactly at the 5-minute window", () => {
    const now = at(10);
    const verdict = evaluateMissionOversightCadence(youngOrphanWorld(5 * 60_000), now);
    expect(verdict).toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
      reasonCode: "heartbeat_stale_while_running" });
    expect(verdict.ghostEntities).toEqual([{ kind: "step", id: "step" }]);
  });

  it("S1-42: a running step without startedAt keeps the immediate ghost verdict (no grace)", () => {
    expect(evaluateMissionOversightCadence(youngOrphanWorld(null), at(1))).toMatchObject({ state: "RUNNING",
      wouldTrigger: true, triggerKind: "liveness_ghost" });
  });

  it("S1-42: a stale heartbeat next to a young step ghosts only the heartbeat", () => {
    const s = youngOrphanWorld(30_000);
    s.heartbeats.push({ id: "hb", status: "running", observedAt: at(0), startedAt: at(0), finishedAt: null,
      allowedIntervalMs: 5 * 60_000, stepId: null, current: true });
    const verdict = evaluateMissionOversightCadence(s, at(10));
    expect(verdict).toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost" });
    expect(verdict.ghostEntities).toEqual([{ kind: "heartbeat", id: "hb" }]);
  });

  it("S1-48: a step whose only wake is still queued stays RUNNING/none at 4s and after 5 minutes", () => {
    // Reversal of the S1-42 expectation (plan S1-48 (e)): a queued run of the same step is
    // that step's own work waiting in the queue (agent at its concurrency limit), not a
    // missing heartbeat. heartbeat-queued-stale-recovery (900s once capacity frees) stays
    // the bound, so no cadence upper bound is invented. At 4s the step is inside the orphan
    // grace; at 5min the queued wake itself is the exemption — both stay wouldTrigger:false,
    // and the distinct reason code proves which rule holds at each point. Rework 1 (verdict
    // fk_fbd95e05b406) binds the exemption to awaitingStartStepId: the reader sets it only
    // for an admission whose wake names the typed step, whose agent can start runs and
    // which belongs to the step's present start; this unit test pins the cadence side of
    // that contract.
    const world = (startedAgoMs: number): CadenceSnapshot => {
      const s = youngOrphanWorld(startedAgoMs);
      s.heartbeats.push({ id: "wake", status: "queued", current: true, observedAt: at(9), startedAt: null,
        finishedAt: null, allowedIntervalMs: 15 * 60_000, stepId: "step", awaitingStartStepId: "step" });
      return s;
    };
    expect(evaluateMissionOversightCadence(world(4_000), at(10)))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none", reasonCode: "running_with_fresh_heartbeat" });
    expect(evaluateMissionOversightCadence(world(5 * 60_000), at(10)))
      .toMatchObject({ state: "RUNNING", wouldTrigger: false, triggerKind: "none", reasonCode: "running_with_queued_heartbeat" });
  });

  it("S1-48: a queued heartbeat of another step, or a mission-level wake, does not exempt the running step", () => {
    // The exemption is per-step through awaitingStartStepId (rework 1): a row awaiting
    // another step, and a mission-level wake with no step binding at all, exempt nothing.
    const otherStep = youngOrphanWorld(5 * 60_000);
    otherStep.heartbeats.push({ id: "hb-other", status: "queued", current: true, observedAt: at(9), startedAt: null,
      finishedAt: null, allowedIntervalMs: 15 * 60_000, stepId: "other-step", awaitingStartStepId: "other-step" });
    const verdict = evaluateMissionOversightCadence(otherStep, at(10));
    expect(verdict).toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
      reasonCode: "heartbeat_stale_while_running" });
    expect(verdict.ghostEntities).toEqual([{ kind: "step", id: "step" }]);
    // A mission-level wake (no step binding, e.g. the liveness wake itself) exempts no step.
    const missionWake = youngOrphanWorld(5 * 60_000);
    missionWake.heartbeats.push({ id: "hb-mission", status: "queued", current: true, observedAt: at(9), startedAt: null,
      finishedAt: null, allowedIntervalMs: 15 * 60_000, stepId: null, awaitingStartStepId: null });
    expect(evaluateMissionOversightCadence(missionWake, at(10)))
      .toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost" });
  });

  it("S1-48: without a queued run the 5-minute orphan rule and a stale live heartbeat of another step still ghost", () => {
    const none = youngOrphanWorld(5 * 60_000);
    const verdict = evaluateMissionOversightCadence(none, at(10));
    expect(verdict).toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
      reasonCode: "heartbeat_stale_while_running" });
    expect(verdict.ghostEntities).toEqual([{ kind: "step", id: "step" }]);
    const staleOther = youngOrphanWorld(5 * 60_000);
    staleOther.heartbeats.push({ id: "hb-stale", status: "running", observedAt: at(0), startedAt: at(0), finishedAt: null,
      allowedIntervalMs: 5 * 60_000, stepId: "other-step", current: true });
    const staleVerdict = evaluateMissionOversightCadence(staleOther, at(10));
    expect(staleVerdict).toMatchObject({ state: "RUNNING", wouldTrigger: true, triggerKind: "liveness_ghost",
      reasonCode: "heartbeat_stale_while_running" });
    expect(staleVerdict.ghostEntities).toEqual([{ kind: "heartbeat", id: "hb-stale" }, { kind: "step", id: "step" }]);
  });

  it("pending human approval has no invented timeout; another runnable unit is not exempted", () => {
    const s = snapshot();
    s.waits.push({ id: "approval", kind: "approval", until: null, satisfiedAt: null });
    expect(evaluateMissionOversightCadence(s, at(600))).toMatchObject({ state: "WAITING_EXPLICIT", wouldTrigger: false });
    s.steps.push({ id: "other", status: "pending", version: 0, generation: 0, retryCount: 0, iterationIndex: 0,
      startedAt: null, completedAt: null, readySince: at(0), current: true });
    expect(evaluateMissionOversightCadence(s, at(600))).toMatchObject({ state: "READY_NOT_STARTED", wouldTrigger: true });
  });

  it("actual wait satisfaction and retry-stage transitions count, not repeated no-change or observations", () => {
    const s = snapshot();
    s.waits.push({ id: "approval", kind: "approval", until: null, satisfiedAt: at(10) });
    s.events = [event("retry", 11, "workflow_step_retry_scheduled", "workflow_retry", "failed", "pending"),
      event("noop", 12, "workflow_step_status_transition", "workflow_sync", "pending", "pending"),
      event("card", 13, "owner_tool_recovery_target_v1", "mission_owner_recovery")];
    expect(evaluateMissionOversightCadence(s, at(14)).computedTimestamps.last_progress_at).toBe(at(11).toISOString());
  });

  it("input generation is deterministic, insensitive to row order/time, and changes with attempt versions", () => {
    const s = running();
    s.events = [event("a", 1, "workflow_step_status_transition", "workflow_sync", "pending", "running"),
      event("b", 2, "workflow_step_status_transition", "workflow_sync", "running", "completed")];
    const first = evaluateMissionOversightCadence(s, at(26));
    const reordered = { ...s, events: [...s.events].reverse() };
    expect(evaluateMissionOversightCadence(reordered, at(27)).inputGeneration).toEqual(first.inputGeneration);
    s.runs[0].version++;
    expect(evaluateMissionOversightCadence(s, at(26)).inputGeneration).not.toEqual(first.inputGeneration);
    expect(first.inputGeneration).toMatchObject({ schemaVersion: 1, runs: [{ id: "run", version: 4 }] });
  });

  it("failure wins over live work, and stale work is not hidden by unrelated explicit waits", () => {
    const s = running(false);
    s.waits.push({ id: "wait", kind: "operator_decision", until: null, satisfiedAt: null });
    expect(evaluateMissionOversightCadence(s, at(26)).triggerKind).toBe("liveness_ghost");
    s.runs[0].status = "failed";
    expect(evaluateMissionOversightCadence(s, at(26)).triggerKind).toBe("immediate_failure");
  });
});
