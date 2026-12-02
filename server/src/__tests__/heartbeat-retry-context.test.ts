import { describe, expect, it } from "vitest";
import {
  evaluateHeartbeatFailureAutoRetryPolicy,
  TURN_BUDGET_CONTINUATION_COUNT_KEY,
} from "../services/heartbeat-retry-context.js";

describe("evaluateHeartbeatFailureAutoRetryPolicy", () => {
  it("allows one turn-budget continuation when a session checkpoint exists", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: {},
    })).toEqual({ action: "continue_once", reason: "turn_budget_resume" });
  });

  it("blocks blind full retry when turn budget exhaustion has no session checkpoint", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded",
      sessionIdAfter: null,
      contextSnapshot: {},
    })).toEqual({ action: "block", reason: "turn_budget_missing_session_checkpoint" });
  });

  it("blocks a second turn-budget continuation", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: { [TURN_BUDGET_CONTINUATION_COUNT_KEY]: 1 },
    })).toEqual({ action: "block", reason: "turn_budget_retry_exhausted" });
  });

  it("blocks over-cap continuations beyond three segments", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_exceeded",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: { [TURN_BUDGET_CONTINUATION_COUNT_KEY]: 3 },
    })).toEqual({ action: "block", reason: "turn_budget_retry_exhausted" });
  });

  it("always blocks blind automatic retry after no_progress_loop", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "no_progress_loop",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: {},
    })).toEqual({ action: "block", reason: "no_progress_loop" });
  });

  it("blocks continuation dispatch when the same session would rotate", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_continuation_would_rotate",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: {},
    })).toEqual({ action: "block", reason: "turn_budget_continuation_would_rotate" });
  });

  it("blocks continuation dispatch when the original checkpoint is missing or changed", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "turn_budget_continuation_checkpoint_invalid",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: {},
    })).toEqual({ action: "block", reason: "turn_budget_continuation_checkpoint_invalid" });
  });

  it("does not intercept ordinary adapter failure retry policy", () => {
    expect(evaluateHeartbeatFailureAutoRetryPolicy({
      errorCode: "adapter_failed",
      sessionIdAfter: "/tmp/pi-session.jsonl",
      contextSnapshot: {},
    })).toEqual({ action: "not_applicable" });
  });
});
