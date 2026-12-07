// @vitest-environment node

import { describe, expect, it } from "vitest";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";
import { queryKeys } from "../lib/queryKeys";
import type { LiveEvent } from "@paperwork/shared";

describe("LiveUpdatesProvider issue invalidation", () => {
  it("refreshes touched inbox queries for issue activity", () => {
    const invalidations: unknown[] = [];
    const queryClient = {
      invalidateQueries: (input: unknown) => {
        invalidations.push(input);
      },
      getQueryData: () => undefined,
    };

    __liveUpdatesTestUtils.invalidateActivityQueries(
      queryClient as never,
      "company-1",
      {
        entityType: "issue",
        entityId: "issue-1",
        details: null,
      },
    );

    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.listTouchedByMe("company-1"),
    });
    expect(invalidations).toContainEqual({
      queryKey: queryKeys.issues.listUnreadTouchedByMe("company-1"),
    });
  });
});

describe("LiveUpdatesProvider actor attribution", () => {
  const emptyClient = {
    invalidateQueries: () => {},
    getQueryData: () => undefined,
  };

  it("returns trimmed actorName for user actors", () => {
    expect(
      __liveUpdatesTestUtils.resolveActorLabel(emptyClient as never, "company-1", "user", "user-1", "  Alice Kim  "),
    ).toBe("Alice Kim");
  });

  it("falls back to Board for local-board and missing/blank actor names", () => {
    for (const actorName of ["Board", undefined, null, "", "   "]) {
      expect(
        __liveUpdatesTestUtils.resolveActorLabel(emptyClient as never, "company-1", "user", "local-board", actorName),
      ).toBe("Board");
    }
  });

  it("resolves agent, system, and fallback actor labels regardless of actorName", () => {
    const clientWithAgent = {
      invalidateQueries: () => {},
      getQueryData: (key: readonly unknown[]) =>
        key[0] === "agents" ? [{ id: "agent-12345678", name: "Planner" }] : undefined,
    };
    expect(
      __liveUpdatesTestUtils.resolveActorLabel(clientWithAgent as never, "company-1", "agent", "agent-12345678", "Ignored"),
    ).toBe("Planner");
    expect(
      __liveUpdatesTestUtils.resolveActorLabel(emptyClient as never, "company-1", "agent", "agent-abcdef99", "Ignored"),
    ).toBe("Agent agent-ab");
    expect(
      __liveUpdatesTestUtils.resolveActorLabel(emptyClient as never, "company-1", "system", null, "Ignored"),
    ).toBe("System");
    expect(
      __liveUpdatesTestUtils.resolveActorLabel(emptyClient as never, "company-1", null, null, "Ignored"),
    ).toBe("Someone");
  });

  it("formats activity toast title with actorName, falls back to Board, and suppresses self-activity", () => {
    const payload = {
      entityType: "issue",
      entityId: "issue-1",
      action: "issue.created",
      actorType: "user",
      actorId: "user-alice",
      actorName: "Alice Kim",
      details: { identifier: "PAP-12", title: "Verify UI attribution" },
    };

    const namedToast = __liveUpdatesTestUtils.buildActivityToast(
      emptyClient as never,
      "company-1",
      payload,
      { userId: "user-bob", agentId: null },
    );
    expect(namedToast?.title).toBe("Alice Kim created PAP-12");

    const fallbackToast = __liveUpdatesTestUtils.buildActivityToast(
      emptyClient as never,
      "company-1",
      { ...payload, actorId: "local-board", actorName: undefined },
      { userId: "user-bob", agentId: null },
    );
    expect(fallbackToast?.title).toBe("Board created PAP-12");

    const selfToast = __liveUpdatesTestUtils.buildActivityToast(
      emptyClient as never,
      "company-1",
      payload,
      { userId: "user-alice", agentId: null },
    );
    expect(selfToast).toBeNull();
  });
});

describe("LiveUpdatesProvider collab and endpoint invalidations", () => {
  function liveEvent(type: LiveEvent["type"], payload: Record<string, unknown>, companyId = "company-1"): LiveEvent {
    return { id: 1, companyId, type, createdAt: "2026-01-01T00:00:00.000Z", payload };
  }

  function harness() {
    const keys: unknown[][] = [];
    const queryClient = {
      invalidateQueries: (input: { queryKey: unknown[] }) => { keys.push(input.queryKey); },
      getQueryData: () => undefined,
    };
    return { keys, queryClient };
  }

  function dispatch(target: ReturnType<typeof harness>, event: LiveEvent) {
    __liveUpdatesTestUtils.handleLiveEvent(
      target.queryClient as never,
      "company-1",
      event,
      () => null,
      { cooldownHits: new Map(), suppressUntil: 0 },
      { userId: null, agentId: null },
    );
  }

  it("collab.message.created invalidates scoped message, thread, and huddle queries", () => {
    const target = harness();
    dispatch(target, liveEvent("collab.message.created", { channelId: "channel-1", threadId: "thread-1" }));
    expect(target.keys).toEqual([
      ["collab-messages", "company-1", "channel-1", "thread-1"],
      ["collab-threads", "company-1", "channel-1"],
      ["exception-huddle", "company-1", "thread-1"],
    ]);
  });

  it("collab.message.created falls back to company-scoped message and thread queries", () => {
    const target = harness();
    dispatch(target, liveEvent("collab.message.created", {}));
    expect(target.keys).toEqual([
      ["collab-messages", "company-1"],
      ["collab-threads", "company-1"],
    ]);
  });

  it("collab.thread.updated invalidates channels, scoped threads, and huddle queries", () => {
    const target = harness();
    dispatch(target, liveEvent("collab.thread.updated", { channelId: "channel-1", threadId: "thread-1" }));
    expect(target.keys).toEqual([
      ["collab-channels", "company-1"],
      ["collab-threads", "company-1", "channel-1"],
      ["exception-huddle", "company-1", "thread-1"],
    ]);
  });

  it("collab.thread.updated falls back to company-scoped thread queries without a channel", () => {
    const target = harness();
    dispatch(target, liveEvent("collab.thread.updated", { threadId: "thread-1" }));
    expect(target.keys).toEqual([
      ["collab-channels", "company-1"],
      ["collab-threads", "company-1"],
      ["exception-huddle", "company-1", "thread-1"],
    ]);
  });

  it("endpoint.task.updated invalidates endpoint list and audit queries", () => {
    const target = harness();
    dispatch(target, liveEvent("endpoint.task.updated", { deviceId: "device-1", action: "task_queued" }));
    expect(target.keys).toEqual([
      ["endpoint-bots", "company-1"],
      ["endpoint-bot-audit", "company-1"],
    ]);
  });

  it("ignores collab and endpoint events for other companies", () => {
    for (const type of ["collab.message.created", "collab.thread.updated", "endpoint.task.updated"] as const) {
      const target = harness();
      dispatch(target, liveEvent(type, { channelId: "channel-1", threadId: "thread-1" }, "other-company"));
      expect(target.keys).toEqual([]);
    }
  });
});
