import { describe, expect, it } from "vitest";
import { planContextOverflowRecovery } from "../services/context-overflow-planner.js";

describe("planContextOverflowRecovery", () => {
  it("returns none when current tokens are under the context limit", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 800,
      maxContextTokens: 1_000,
      toolOutputTokens: 100,
      prunableTurnTokens: 200,
      compactableTokens: 300,
    })).toEqual({
      overflowTokens: 0,
      actions: ["none"],
      estimatedTokensAfter: 800,
      fitsAfterPlan: true,
    });
  });

  it("solves overflow with tool output trimming alone", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 1_200,
      maxContextTokens: 1_000,
      toolOutputTokens: 250,
      prunableTurnTokens: 200,
      compactableTokens: 200,
    })).toEqual({
      overflowTokens: 200,
      actions: ["trim_tool_outputs"],
      estimatedTokensAfter: 950,
      fitsAfterPlan: true,
    });
  });

  it("trims tool outputs and prunes old turns when trimming alone is insufficient", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 1_500,
      maxContextTokens: 1_000,
      toolOutputTokens: 200,
      prunableTurnTokens: 400,
      compactableTokens: 500,
    })).toEqual({
      overflowTokens: 500,
      actions: ["trim_tool_outputs", "prune_old_turns"],
      estimatedTokensAfter: 900,
      fitsAfterPlan: true,
    });
  });

  it("uses all three recovery steps when needed", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 2_000,
      maxContextTokens: 1_000,
      toolOutputTokens: 200,
      prunableTurnTokens: 300,
      compactableTokens: 500,
    })).toEqual({
      overflowTokens: 1_000,
      actions: ["trim_tool_outputs", "prune_old_turns", "compact_session"],
      estimatedTokensAfter: 1_000,
      fitsAfterPlan: true,
    });
  });

  it("appends reject_oversize when recovery cannot fit the context", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 2_000,
      maxContextTokens: 1_000,
      toolOutputTokens: 100,
      prunableTurnTokens: 100,
      compactableTokens: 100,
    })).toEqual({
      overflowTokens: 1_000,
      actions: ["trim_tool_outputs", "prune_old_turns", "compact_session", "reject_oversize"],
      estimatedTokensAfter: 1_700,
      fitsAfterPlan: false,
    });
  });

  it("sanitizes negative, NaN, infinite, and fractional counts before planning", () => {
    expect(planContextOverflowRecovery({
      currentTokens: 1_000.9,
      maxContextTokens: 500.8,
      toolOutputTokens: -25,
      prunableTurnTokens: Number.NaN,
      compactableTokens: Number.POSITIVE_INFINITY,
    })).toEqual({
      overflowTokens: 500,
      actions: ["reject_oversize"],
      estimatedTokensAfter: 1_000,
      fitsAfterPlan: false,
    });

    expect(planContextOverflowRecovery({
      currentTokens: 1_000.9,
      maxContextTokens: 500.8,
      toolOutputTokens: 200.7,
      prunableTurnTokens: 300.2,
      compactableTokens: 999.9,
    })).toEqual({
      overflowTokens: 500,
      actions: ["trim_tool_outputs", "prune_old_turns"],
      estimatedTokensAfter: 500,
      fitsAfterPlan: true,
    });
  });
});
