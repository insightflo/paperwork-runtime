import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { CadenceVerdict } from "../services/mission-oversight-cadence.js";
import {
  computeMissionOwnerPeriodicReviewFingerprint,
  MAX_PERIODIC_OVERSIGHT_RUNS,
  maybeDispatchMissionOwnerPeriodicReview,
} from "../services/missions/supervision-periodic-review.js";

const mocks = vi.hoisted(() => ({ evaluateMissionOversightForMission: vi.fn() }));
vi.mock("../services/mission-oversight-shadow.js", () => ({
  evaluateMissionOversightForMission: mocks.evaluateMissionOversightForMission,
}));

type Input = Parameters<typeof maybeDispatchMissionOwnerPeriodicReview>[0];
type Unit = Input["executionSnapshot"]["units"][number];

const NOW = new Date("2026-11-29T02:00:00.000Z");
const WAKE_EVENT = "mission_owner_periodic_review_wake";
const mission = {
  id: "mission-1",
  companyId: "company-1",
  status: "active",
  createdAt: new Date(NOW.getTime() - 31 * 60_000),
} as unknown as Input["mission"];

function unit(status: string, id = `unit-${status}`): Unit {
  return {
    id,
    kind: "native_workflow_run",
    status,
    sourceRef: {
      type: "native_workflow_run",
      id,
      workflowRunId: null,
      stepId: null,
      issueId: null,
      pluginId: null,
      externalId: null,
    },
  } as unknown as Unit;
}

function verdict(overrides: Partial<CadenceVerdict> = {}): CadenceVerdict {
  return {
    schemaVersion: 1,
    state: "FAILURE_OR_RECOVERY_NEEDED",
    wouldTrigger: true,
    triggerKind: "immediate_failure",
    reasonCode: "failure_event_present",
    failureEntities: [{ kind: "step", id: "step-1", status: "failed", version: 2 }],
    ghostEntities: [],
    computedTimestamps: {
      last_event_at: null,
      last_progress_at: null,
      last_observed_at: null,
      oldest_running_heartbeat_at: null,
    },
    inputGeneration: { schemaVersion: 1, fingerprint: "input", runs: [], steps: [] },
    ...overrides,
  };
}

function fingerprintFor(units: Unit[], observedVerdict = verdict()) {
  return computeMissionOwnerPeriodicReviewFingerprint({
    openOwnerActionIds: [],
    problemUnits: units
      .filter((row) => row.status === "failed" || row.status === "blocked")
      .map((row) => ({ key: `native_workflow_run:${row.id}`, status: row.status })),
    inFlightUnits: units
      .filter((row) => ["pending", "running", "failed", "cancelled", "timed_out"].includes(row.status))
      .map((row) => ({ key: `native_workflow_run:${row.id}`, status: row.status })),
    oversight: {
      state: observedVerdict.state,
      triggerKind: observedVerdict.triggerKind,
      reasonCode: observedVerdict.reasonCode,
      failureEntities: observedVerdict.failureEntities,
      ghostEntities: observedVerdict.ghostEntities,
    },
  });
}

function validPriorClaim(ghostFingerprint: string, consecutiveNoProgress = 1) {
  return { schemaVersion: 1, kind: WAKE_EVENT, ghostFingerprint, consecutiveNoProgress };
}

function harness(units: Unit[], oversightRunCount?: number, missionHasActiveHeartbeat = false, priorPayload: unknown = null) {
  const returning = vi.fn(async () => [{ id: "event-1" }]);
  const onConflictDoNothing = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoNothing }));
  const insert = vi.fn(() => ({ values }));
  const limit = vi.fn(async () => priorPayload ? [{ idempotencyKey: "prior-wake", payload: priorPayload }] : []);
  const orderBy = vi.fn(() => ({ limit }));
  const where = vi.fn(() => ({ orderBy }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const onWake = vi.fn(async () => {});
  const input: Input = {
    db: { insert, select } as unknown as Db,
    deps: { onMissionOwnerPeriodicReviewWakeRequested: onWake },
    mission,
    oversightIssueId: "oversight-1",
    missionIssues: [],
    executionSnapshot: { missionId: mission.id, companyId: mission.companyId, units, runtimes: [] },
    missionHasActiveHeartbeat,
    ...(oversightRunCount === undefined ? {} : { oversightRunCount }),
    now: NOW,
    findings: [],
  };
  return { input, insert, onWake, values };
}

describe("maybeDispatchMissionOwnerPeriodicReview zero-LLM suppression", () => {
  it("computes an order-independent structured fingerprint that changes with material state", () => {
    const input = {
      openOwnerActionIds: ["owner-b", "owner-a"],
      problemUnits: [{ key: "run:2", status: "failed" }, { key: "run:1", status: "blocked" }],
      inFlightUnits: [{ key: "run:2", status: "failed" }, { key: "run:1", status: "blocked" }],
      oversight: {
        state: "FAILURE_OR_RECOVERY_NEEDED" as const,
        triggerKind: "immediate_failure" as const,
        reasonCode: "failure_event_present",
        failureEntities: [
          { kind: "step" as const, id: "step-2", status: "failed", version: 1 },
          { kind: "step" as const, id: "step-1", status: "failed", version: 1 },
        ],
        ghostEntities: [],
      },
    };
    const reversed = {
      ...input,
      openOwnerActionIds: [...input.openOwnerActionIds].reverse(),
      problemUnits: [...input.problemUnits].reverse(),
      inFlightUnits: [...input.inFlightUnits].reverse(),
      oversight: { ...input.oversight, failureEntities: [...input.oversight.failureEntities].reverse() },
    };

    expect(computeMissionOwnerPeriodicReviewFingerprint(input)).toBe(computeMissionOwnerPeriodicReviewFingerprint(reversed));
    expect(computeMissionOwnerPeriodicReviewFingerprint({
      ...input,
      problemUnits: [{ key: "run:2", status: "timed_out" }, { key: "run:1", status: "blocked" }],
    })).not.toBe(computeMissionOwnerPeriodicReviewFingerprint(input));
  });

  it("suppresses at the five-run cap even when a problem unit exists", async () => {
    const { input, insert, onWake } = harness([unit("failed")], MAX_PERIODIC_OVERSIGHT_RUNS);

    await maybeDispatchMissionOwnerPeriodicReview(input);

    expect(onWake).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("suppresses healthy active heartbeat runs and still wakes stalled runs below the cap", async () => {
    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict());
    const healthy = harness([unit("running")], 1, true);
    await maybeDispatchMissionOwnerPeriodicReview(healthy.input);
    expect(healthy.onWake).not.toHaveBeenCalled();
    expect(healthy.insert).not.toHaveBeenCalled();

    const stalled = harness([unit("running")], 1, false);
    await maybeDispatchMissionOwnerPeriodicReview(stalled.input);
    expect(stalled.onWake).toHaveBeenCalledTimes(1);
    expect(stalled.insert).toHaveBeenCalledTimes(1);
  });

  it("still wakes below the cap for a failed unit and catches callback failures", async () => {
    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict());
    const { input, insert, onWake } = harness([unit("failed")], MAX_PERIODIC_OVERSIGHT_RUNS - 1);
    onWake.mockRejectedValueOnce(new Error("wake failed"));

    await expect(maybeDispatchMissionOwnerPeriodicReview(input)).resolves.toBeUndefined();

    expect(insert).toHaveBeenCalledTimes(1);
    expect(onWake).toHaveBeenCalledTimes(1);
  });

  it("suppresses a redundant wake when the structured periodic fingerprint is unchanged", async () => {
    const units = [unit("failed", "failed-1"), unit("running", "running-1")];
    const observedVerdict = verdict();
    mocks.evaluateMissionOversightForMission.mockResolvedValue(observedVerdict);
    const { input, insert, onWake } = harness(units, 1, false, validPriorClaim(fingerprintFor(units, observedVerdict)));

    await maybeDispatchMissionOwnerPeriodicReview(input);

    expect(onWake).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it("wakes immediately when the structured periodic fingerprint materially changes", async () => {
    const units = [unit("failed", "failed-1")];
    const observedVerdict = verdict();
    mocks.evaluateMissionOversightForMission.mockResolvedValue(observedVerdict);
    const { input, insert, onWake, values } = harness(units, 1, false, validPriorClaim("0123456789abcdef", 3));

    await maybeDispatchMissionOwnerPeriodicReview(input);

    expect(onWake).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({
        schemaVersion: 1,
        kind: WAKE_EVENT,
        ghostFingerprint: fingerprintFor(units, observedVerdict),
        consecutiveNoProgress: 1,
      }),
    }));
  });

  it("fails open when the prior periodic fingerprint is missing or malformed", async () => {
    const units = [unit("failed", "failed-1")];
    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict());
    for (const priorPayload of [null, { schemaVersion: 1, kind: WAKE_EVENT, ghostFingerprint: "not-a-fingerprint", consecutiveNoProgress: 8 }]) {
      const { input, insert, onWake } = harness(units, 1, false, priorPayload);

      await maybeDispatchMissionOwnerPeriodicReview(input);

      expect(onWake).toHaveBeenCalledTimes(1);
      expect(insert).toHaveBeenCalledTimes(1);
    }
  });
});
