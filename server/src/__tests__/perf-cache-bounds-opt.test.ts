import { describe, expect, it } from "vitest";
import { createAgentOpenWaitStore } from "../services/agent-open-waits.js";

function register(store: ReturnType<typeof createAgentOpenWaitStore>, index = 0, overrides: Record<string, unknown> = {}) {
  return store.registerWait({
    companyId: "company-a",
    agentId: `agent-${index}`,
    eventKey: (overrides.eventKey as string) ?? "approval-needed",
    note: "needs approval",
    requestContext: { runId: `run-${index}` },
    ttlMs: overrides.ttlMs as number | undefined,
    nowMs: overrides.nowMs as number | undefined,
  });
}

describe("agent-open-waits terminal-entry eviction", () => {
  it("evicts resumed waits immediately while preserving the returned resumed snapshots", () => {
    const store = createAgentOpenWaitStore();
    const first = register(store, 1, { nowMs: 1_000 });
    const second = register(store, 2, { nowMs: 1_001 });
    const unrelated = register(store, 3, { eventKey: "other-event", nowMs: 1_002 });
    expect(store.storedWaitCount()).toBe(3);

    const resumed = store.matchEvent({
      companyId: "company-a",
      eventKey: "approval-needed",
      payload: { approved: true },
      nowMs: 2_000,
    });

    expect(resumed.map((wait) => wait.id).sort()).toEqual([first.id, second.id].sort());
    expect(resumed.every((wait) => wait.status === "resumed" && wait.matchedPayload?.approved === true)).toBe(true);
    expect(store.storedWaitCount()).toBe(1);
    expect(store.listActiveWaits("company-a", undefined, 2_000).map((wait) => wait.id)).toEqual([unrelated.id]);
    expect(store.matchEvent({ companyId: "company-a", eventKey: "approval-needed", payload: {}, nowMs: 2_001 })).toEqual([]);
  });

  it("evicts cancelled waits immediately and keeps repeated cancellation false", () => {
    const store = createAgentOpenWaitStore();
    const wait = register(store, 1, { nowMs: 1_000 });
    expect(store.storedWaitCount()).toBe(1);

    expect(store.cancelWait("company-a", wait.id)).toBe(true);
    expect(store.storedWaitCount()).toBe(0);
    expect(store.cancelWait("company-a", wait.id)).toBe(false);
    expect(store.listActiveWaits("company-a", undefined, 1_001)).toEqual([]);
  });

  it("evicts expired waits during pruning without touching unexpired active waits", () => {
    const store = createAgentOpenWaitStore();
    register(store, 1, { ttlMs: 100, nowMs: 1_000 });
    const active = register(store, 2, { ttlMs: 10_000, nowMs: 1_000 });
    expect(store.storedWaitCount()).toBe(2);

    expect(store.listActiveWaits("company-a", undefined, 1_100).map((wait) => wait.id)).toEqual([active.id]);
    expect(store.storedWaitCount()).toBe(1);
    expect(store.listActiveWaits("company-a", "agent-2", 1_101)[0]).toMatchObject({
      id: active.id,
      status: "waiting",
      requestContext: { runId: "run-2" },
    });
  });

  it("does not accumulate terminal entries across repeated resolve/cancel/expire cycles", () => {
    const store = createAgentOpenWaitStore();
    for (let index = 0; index < 100; index += 1) {
      const eventKey = `event-${index}`;
      const wait = register(store, index, { eventKey, ttlMs: 1, nowMs: index * 10 });
      if (index % 3 === 0) {
        store.matchEvent({ companyId: "company-a", eventKey, payload: {}, nowMs: index * 10 });
      } else if (index % 3 === 1) {
        store.cancelWait("company-a", wait.id);
      } else {
        store.listActiveWaits("company-a", undefined, index * 10 + 2);
      }
      expect(store.storedWaitCount()).toBe(0);
    }

    const active = [0, 1, 2].map((index) => register(store, index, { eventKey: `active-${index}`, nowMs: 2_000 }));
    expect(store.storedWaitCount()).toBe(active.length);
    expect(store.listActiveWaits("company-a", undefined, 2_001).map((wait) => wait.id).sort())
      .toEqual(active.map((wait) => wait.id).sort());
  });
});
