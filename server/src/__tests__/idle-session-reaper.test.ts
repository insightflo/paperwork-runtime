import { describe, expect, it } from "vitest";
import {
  DEFAULT_IDLE_SESSION_TTL_MS,
  DEFAULT_MAX_REAP_PER_SWEEP,
  planIdleSessionReap,
  type AgentSessionRecord,
} from "../services/idle-session-reaper.js";

function session(overrides: Partial<AgentSessionRecord> & { sessionId: string }): AgentSessionRecord {
  return {
    lastActivityAtMs: 0,
    hasRunningHeartbeat: false,
    ...overrides,
  };
}

describe("idle session reaper policy", () => {
  it("exports deterministic default thresholds", () => {
    expect(DEFAULT_IDLE_SESSION_TTL_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_MAX_REAP_PER_SWEEP).toBe(20);
  });

  it("never reaps sessions with a running heartbeat or pinned flag", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "active", hasRunningHeartbeat: true, tokenFootprint: 900 }),
        session({ sessionId: "pinned", pinned: true, tokenFootprint: 800 }),
        session({ sessionId: "reapable", tokenFootprint: 100 }),
      ],
      10_000,
      { idleTtlMs: 1_000 },
    );

    expect(result).toEqual({
      reapIds: ["reapable"],
      keptCount: 2,
      estimatedFreedTokens: 100,
    });
  });

  it("reaps exactly at the TTL boundary and keeps sessions inside it", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "before-boundary", lastActivityAtMs: 8_999 }),
        session({ sessionId: "at-boundary", lastActivityAtMs: 9_000 }),
        session({ sessionId: "inside-ttl", lastActivityAtMs: 9_001 }),
      ],
      10_000,
      { idleTtlMs: 1_000 },
    );

    expect(result.reapIds).toEqual(["before-boundary", "at-boundary"]);
    expect(result.keptCount).toBe(1);
  });

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
  ])("falls back to the default TTL for invalid idleTtlMs %s", (idleTtlMs) => {
    const nowMs = DEFAULT_IDLE_SESSION_TTL_MS + 10_000;
    const result = planIdleSessionReap(
      [
        session({ sessionId: "idle", lastActivityAtMs: 10_000 }),
        session({ sessionId: "fresh", lastActivityAtMs: 10_001 }),
      ],
      nowMs,
      { idleTtlMs },
    );

    expect(result.reapIds).toEqual(["idle"]);
    expect(result.keptCount).toBe(1);
  });

  it("accepts zero as a valid TTL override", () => {
    const result = planIdleSessionReap(
      [session({ sessionId: "immediate", lastActivityAtMs: 10_000 })],
      10_000,
      { idleTtlMs: 0 },
    );

    expect(result.reapIds).toEqual(["immediate"]);
  });

  it("uses the default TTL when no override is provided", () => {
    const nowMs = DEFAULT_IDLE_SESSION_TTL_MS + 10_000;
    const result = planIdleSessionReap(
      [
        session({ sessionId: "idle", lastActivityAtMs: 10_000 }),
        session({ sessionId: "fresh", lastActivityAtMs: 10_001 }),
      ],
      nowMs,
    );

    expect(result.reapIds).toEqual(["idle"]);
    expect(result.keptCount).toBe(1);
  });

  it("orders candidates oldest-first and breaks ties by session id", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "z-newer", lastActivityAtMs: 5_000 }),
        session({ sessionId: "b-tie", lastActivityAtMs: 1_000 }),
        session({ sessionId: "a-tie", lastActivityAtMs: 1_000 }),
        session({ sessionId: "c-oldest", lastActivityAtMs: 500 }),
      ],
      10_000,
      { idleTtlMs: 1_000 },
    );

    expect(result.reapIds).toEqual(["c-oldest", "a-tie", "b-tie", "z-newer"]);
  });

  it("caps the sweep at maxReap while keeping the remaining sessions", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "newest", lastActivityAtMs: 4_000 }),
        session({ sessionId: "oldest", lastActivityAtMs: 1_000 }),
        session({ sessionId: "middle", lastActivityAtMs: 2_000 }),
        session({ sessionId: "second-newest", lastActivityAtMs: 3_000 }),
      ],
      10_000,
      { idleTtlMs: 1_000, maxReap: 2 },
    );

    expect(result).toEqual({
      reapIds: ["oldest", "middle"],
      keptCount: 2,
      estimatedFreedTokens: 0,
    });
  });

  it("uses the default maxReap cap", () => {
    const sessions = Array.from({ length: DEFAULT_MAX_REAP_PER_SWEEP + 2 }, (_, index) =>
      session({
        sessionId: `session-${String(index).padStart(2, "0")}`,
        lastActivityAtMs: index,
      }),
    );

    const result = planIdleSessionReap(sessions, 10_000, { idleTtlMs: 1 });

    expect(result.reapIds).toHaveLength(DEFAULT_MAX_REAP_PER_SWEEP);
    expect(result.reapIds[0]).toBe("session-00");
    expect(result.reapIds.at(-1)).toBe("session-19");
    expect(result.keptCount).toBe(2);
  });

  it("sums only sanitized non-negative token footprints for reaped sessions", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "positive", tokenFootprint: 125 }),
        session({ sessionId: "fractional", tokenFootprint: 2.5 }),
        session({ sessionId: "zero", tokenFootprint: 0 }),
        session({ sessionId: "negative", tokenFootprint: -50 }),
        session({ sessionId: "nan", tokenFootprint: Number.NaN }),
        session({ sessionId: "infinite", tokenFootprint: Number.POSITIVE_INFINITY }),
        session({ sessionId: "missing" }),
      ],
      10_000,
      { idleTtlMs: 1_000 },
    );

    expect(result.reapIds).toHaveLength(7);
    expect(result.estimatedFreedTokens).toBe(127.5);
    expect(result.keptCount).toBe(0);
  });

  it("does not count token footprints for sessions protected from reaping", () => {
    const result = planIdleSessionReap(
      [
        session({ sessionId: "active", hasRunningHeartbeat: true, tokenFootprint: 1_000 }),
        session({ sessionId: "pinned", pinned: true, tokenFootprint: 1_000 }),
        session({ sessionId: "fresh", lastActivityAtMs: 9_999, tokenFootprint: 1_000 }),
        session({ sessionId: "idle", tokenFootprint: 25 }),
      ],
      10_000,
      { idleTtlMs: 1_000 },
    );

    expect(result.estimatedFreedTokens).toBe(25);
    expect(result.keptCount).toBe(3);
  });

  it("does not mutate the input session ordering", () => {
    const sessions = [
      session({ sessionId: "newer", lastActivityAtMs: 2_000 }),
      session({ sessionId: "older", lastActivityAtMs: 1_000 }),
    ];
    const originalOrder = sessions.map((entry) => entry.sessionId);

    planIdleSessionReap(sessions, 10_000, { idleTtlMs: 1_000 });

    expect(sessions.map((entry) => entry.sessionId)).toEqual(originalOrder);
  });
});
