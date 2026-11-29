import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { CadenceVerdict } from "../services/mission-oversight-cadence.js";
import { createMissionOversightFailureLane } from "../services/mission-oversight-failure-lane.js";

const mocks = vi.hoisted(() => ({ evaluateMissionOversightForMission: vi.fn() }));
vi.mock("../services/mission-oversight-shadow.js", () => ({
  evaluateMissionOversightForMission: mocks.evaluateMissionOversightForMission,
}));

const WAKE_EVENT = "mission_oversight_failure_wake";
const mission = { id: "mission-1", companyId: "company-1", ownerAgentId: "owner-1" };
const oversightIssue = { id: "oversight-1" };

type FailureEntities = NonNullable<CadenceVerdict["failureEntities"]>;

function rowsQuery(rows: unknown[]) {
  const query = {
    from: vi.fn(() => query),
    where: vi.fn(() => query),
    orderBy: vi.fn(() => query),
    limit: vi.fn(async () => rows),
    then: (onFulfilled: (rows: unknown[]) => unknown, onRejected?: (err: unknown) => unknown) =>
      Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  return query;
}

function failureEntities(version = 1): FailureEntities {
  return [{ kind: "step", id: "step-1", status: "failed", version }];
}

function verdict(version = 1): CadenceVerdict {
  return {
    schemaVersion: 1,
    state: "FAILURE_OR_RECOVERY_NEEDED",
    wouldTrigger: true,
    triggerKind: "immediate_failure",
    reasonCode: "failure_event_present",
    failureEntities: failureEntities(version),
    computedTimestamps: {
      last_event_at: null,
      last_progress_at: null,
      last_observed_at: null,
      oldest_running_heartbeat_at: null,
    },
    inputGeneration: { schemaVersion: 1, fingerprint: `input-${version}`, runs: [], steps: [] },
  };
}

function transitionEvent(id: string, at: string) {
  return { id, companyId: mission.companyId, missionId: mission.id, at };
}

function harness(maxConsecutiveNoProgressWakes?: number) {
  let scannedEvents: unknown[] = [];
  let selectPhase = 0;
  const claims: { idempotencyKey: string; payload: Record<string, unknown> }[] = [];
  const inserted: Record<string, unknown>[] = [];
  const select = vi.fn(() => {
    const phase = selectPhase % 4;
    selectPhase += 1;
    if (phase === 0) return { from: vi.fn(() => rowsQuery(scannedEvents)) };
    if (phase === 1) return { from: vi.fn(() => rowsQuery([mission])) };
    if (phase === 2) return { from: vi.fn(() => rowsQuery([oversightIssue])) };
    return { from: vi.fn(() => rowsQuery(claims)) };
  });
  const values = vi.fn((value: Record<string, unknown>) => ({
    onConflictDoNothing: vi.fn(() => ({ returning: async () => {
      inserted.push(value);
      claims.unshift({ idempotencyKey: String(value.idempotencyKey), payload: value.payload as Record<string, unknown> });
      return [{ id: `claim-${inserted.length}` }];
    } })),
  }));
  const insert = vi.fn(() => ({ values }));
  const wake = vi.fn(async (_input: unknown) => {});
  const lane = createMissionOversightFailureLane({ select, insert } as unknown as Db, {
    failureLaneIntervalMs: 20,
    ...(maxConsecutiveNoProgressWakes === undefined ? {} : { maxConsecutiveNoProgressWakes }),
    onMissionOversightFailureWakeRequested: wake,
  });
  return {
    lane,
    wake,
    claims,
    inserted,
    setScannedEvents(events: unknown[]) { scannedEvents = events; },
  };
}

describe("mission oversight failure lane no-progress guard", () => {
  it("suppresses repeated unchanged failure state and wakes immediately when the failure fingerprint materially changes", async () => {
    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict(1));
    const h = harness();
    h.setScannedEvents([transitionEvent("trigger-1", "2026-11-30T01:00:00.000Z")]);

    await h.lane.run();

    expect(h.wake).toHaveBeenCalledTimes(1);
    expect(h.wake.mock.calls[0][0]).toMatchObject({
      mission: expect.objectContaining({ id: mission.id }),
      issueId: oversightIssue.id,
      verdict: { state: "FAILURE_OR_RECOVERY_NEEDED", reasonCode: "failure_event_present" },
      idempotencyKey: `mission-oversight-failure:${mission.id}:trigger-1`,
    });
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0].payload).toMatchObject({ schemaVersion: 1, kind: WAKE_EVENT, consecutiveNoProgress: 1 });
    expect(String((h.inserted[0].payload as Record<string, unknown>).ghostFingerprint)).toMatch(/^[0-9a-f]{16}$/);

    h.setScannedEvents([transitionEvent("trigger-2", "2026-11-30T01:01:00.000Z")]);
    await h.lane.run();

    expect(h.wake).toHaveBeenCalledTimes(1);
    expect(h.inserted).toHaveLength(1);

    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict(2));
    h.setScannedEvents([transitionEvent("trigger-3", "2026-11-30T01:02:00.000Z")]);
    await h.lane.run();

    expect(h.wake).toHaveBeenCalledTimes(2);
    expect(h.inserted).toHaveLength(2);
    expect(h.inserted[1].payload).toMatchObject({ consecutiveNoProgress: 1 });
    expect((h.inserted[1].payload as Record<string, unknown>).ghostFingerprint)
      .not.toBe((h.inserted[0].payload as Record<string, unknown>).ghostFingerprint);
  });

  it("fails open when the latest failure wake claim is malformed", async () => {
    mocks.evaluateMissionOversightForMission.mockResolvedValue(verdict(1));
    const h = harness(1);
    h.claims.unshift({
      idempotencyKey: "mission-oversight-failure:mission-1:legacy",
      payload: { schemaVersion: 1, kind: WAKE_EVENT, issueId: oversightIssue.id },
    });
    h.setScannedEvents([transitionEvent("trigger-1", "2026-11-30T01:00:00.000Z")]);

    await h.lane.run();

    expect(h.wake).toHaveBeenCalledTimes(1);
    expect(h.inserted).toHaveLength(1);
  });
});
