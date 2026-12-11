// Portions adapted from get-bb/bb (packages/domain/test/lifecycle-diagram.test.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import {
  assertFinalizationTableParity,
  flushHeartbeatLifecycleEffects,
  runHeartbeatLifecycleTransition,
  type HeartbeatLifecycleDeps,
} from "../services/heartbeat-lifecycle-runner.js";

type Row = Awaited<ReturnType<HeartbeatLifecycleDeps["loadRun"]>> & object;

const source = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const baseRow = (patch: Partial<Row>): Row => ({
  id: "run-1", companyId: "co-1", agentId: "agent-1", status: "running",
  executorOwnerId: "owner", executorOwnerLeaseToken: "lease", invocationSource: "timer",
  triggerDetail: null, error: null, ...patch,
}) as Row;

function harness(initial: Row, opts: { casLost?: boolean } = {}) {
  let row = initial;
  const events: string[] = [];
  const setStatus = vi.fn(async (_db: Db, _id: string, status: string, patch?: object, options?: object) => {
    events.push("write");
    if (opts.casLost) return null;
    row = { ...row, status, ...patch } as Row;
    void options;
    return row;
  });
  const deps: HeartbeatLifecycleDeps = {
    loadRun: async () => row,
    setStatus: setStatus as unknown as HeartbeatLifecycleDeps["setStatus"],
    now: () => new Date("2026-12-11T00:00:00Z"),
  };
  const db = { transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb({}) } as unknown as Db;
  return { db, deps, setStatus, events, current: () => row };
}

describe("runHeartbeatLifecycleTransition", () => {
  it("applies a legal move through setHeartbeatRunStatus with a CAS fence and deferred effects", async () => {
    const h = harness(baseRow({ status: "running" }));
    const result = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "run.succeed" }, h.deps);
    expect(result.outcome).toBe("applied");
    expect(h.current().status).toBe("succeeded");
    const [, id, status, patch, options] = h.setStatus.mock.calls[0]!;
    expect([id, status]).toEqual(["run-1", "succeeded"]);
    expect(patch).toMatchObject({ finishedAt: new Date("2026-12-11T00:00:00Z") });
    expect(options).toMatchObject({ expectedStatuses: ["running"], deferLiveEvent: true, deferObservability: true });
    expect(result.postCommit).toEqual([{ kind: "publish_live_event", status: "succeeded" }]);
  });

  it("separates post-commit effects: nothing is published until flush", async () => {
    const h = harness(baseRow({ status: "running" }));
    const publish = vi.fn(() => { h.events.push("publish"); return {} as never; });
    const requeueWakeup = vi.fn(async () => { h.events.push("requeue"); });
    const result = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "reaper.orphan_fail" }, h.deps);
    expect(h.events).toEqual(["write"]);
    await flushHeartbeatLifecycleEffects(result, { publish, requeueWakeup });
    expect(h.events).toEqual(["write", "publish", "requeue"]);
    expect(requeueWakeup).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), "orphan_reaped");
  });

  it("refuses illegal moves without mutating status", async () => {
    const h = harness(baseRow({ status: "queued" }));
    const result = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "run.succeed" }, h.deps);
    expect(result.outcome).toBe("refused");
    expect(result.refusal).toMatchObject({ code: "illegal_move" });
    expect(h.setStatus).not.toHaveBeenCalled();
    expect(h.current().status).toBe("queued");
  });

  it("refuses claim.start without a lease or past the deadline", async () => {
    const noLease = harness(baseRow({ status: "queued", executorOwnerLeaseToken: null }));
    const a = await runHeartbeatLifecycleTransition(noLease.db, { runId: "run-1", move: "claim.start" }, noLease.deps);
    expect(a.refusal).toMatchObject({ code: "predicate_failed", predicate: "hasClaimLease" });
    const late = harness(baseRow({ status: "queued" }));
    const b = await runHeartbeatLifecycleTransition(
      late.db, { runId: "run-1", move: "claim.start", deadlineAtMs: Date.parse("2026-12-10T00:00:00Z") }, late.deps);
    expect(b.refusal).toMatchObject({ code: "predicate_failed", predicate: "withinDeadline" });
    expect(noLease.setStatus).not.toHaveBeenCalled();
    expect(late.setStatus).not.toHaveBeenCalled();
  });

  it("replays idempotently on a terminal run and refuses a different terminal move", async () => {
    const h = harness(baseRow({ status: "cancelled" }));
    const replay = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "run.cancel" }, h.deps);
    expect(replay).toMatchObject({ outcome: "replayed", postCommit: [], refusal: null });
    const other = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "run.succeed" }, h.deps);
    expect(other.refusal).toMatchObject({ code: "terminal_absorbed" });
    expect(h.setStatus).not.toHaveBeenCalled();
  });

  it("reports stale_write when the CAS fence loses and publishes nothing", async () => {
    const h = harness(baseRow({ status: "running" }), { casLost: true });
    const result = await runHeartbeatLifecycleTransition(h.db, { runId: "run-1", move: "run.fail" }, h.deps);
    expect(result).toMatchObject({ outcome: "refused", refusal: { code: "stale_write" }, postCommit: [] });
  });

  it("reports not_found for a missing run", async () => {
    const h = harness(baseRow({}));
    h.deps.loadRun = async () => null;
    expect((await runHeartbeatLifecycleTransition(h.db, { runId: "x", move: "run.fail" }, h.deps)).outcome).toBe("not_found");
  });
});

describe("assertFinalizationTableParity", () => {
  const quoted = (text: string) => [...text.matchAll(/'(\w+)'/g)].map((m) => m[1]!);
  const activeSource = source("../services/heartbeat-finalization/lifecycle-active.ts");
  const finalizationSource = source("../services/heartbeat-finalization/finalization-state.ts");
  const observed = () => ({
    inFlightStatuses: quoted(/status IN \(('queued'[^)]*)\)/.exec(activeSource)![1]!),
    terminalStatuses: quoted(/status IN \(('succeeded'[^)]*)\)/.exec(activeSource)![1]!),
    defaultTerminalOutcome: /terminalOutcome: run\.terminalOutcome \?\? "(\w+)"/.exec(finalizationSource)![1]!,
  });

  it("holds against the real heartbeat-finalization sources", () => {
    expect(observed().terminalStatuses).toHaveLength(4);
    expect(() => assertFinalizationTableParity(observed())).not.toThrow();
    expect(() => assertFinalizationTableParity()).not.toThrow();
  });

  it("detects divergence in terminal, in-flight and default-outcome facts", () => {
    const facts = observed();
    expect(() => assertFinalizationTableParity({ ...facts, terminalStatuses: facts.terminalStatuses.slice(1) }))
      .toThrow(/terminal statuses/);
    expect(() => assertFinalizationTableParity({ ...facts, inFlightStatuses: ["queued"] })).toThrow(/in-flight/);
    expect(() => assertFinalizationTableParity({ ...facts, defaultTerminalOutcome: "running" }))
      .toThrow(/default terminal outcome/);
  });
});
