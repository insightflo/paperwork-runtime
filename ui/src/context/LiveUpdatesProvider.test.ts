// @vitest-environment node

import { describe, expect, it } from "vitest";
import { __liveUpdatesTestUtils } from "./LiveUpdatesProvider";
import { queryKeys } from "../lib/queryKeys";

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
