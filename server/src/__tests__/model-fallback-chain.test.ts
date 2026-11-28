import { describe, expect, it } from "vitest";
import {
  selectNextFallbackAdapter,
  type AdapterCandidate,
} from "../services/model-fallback-chain.js";

function healthyCandidate(overrides: Partial<AdapterCandidate> & Pick<AdapterCandidate, "adapterType" | "model">): AdapterCandidate {
  return {
    healthy: true,
    remainingHeadroomPct: 80,
    ...overrides,
  };
}

describe("selectNextFallbackAdapter", () => {
  it("excludes the failed adapter type before selecting a fallback", () => {
    const candidates: AdapterCandidate[] = [
      healthyCandidate({ adapterType: "claude_local", model: "claude-primary", remainingHeadroomPct: 99 }),
      healthyCandidate({ adapterType: "codex_local", model: "gpt-secondary", remainingHeadroomPct: 80 }),
    ];

    const result = selectNextFallbackAdapter({
      failedAdapterType: "claude_local",
      candidates,
    });

    expect(result).toEqual({
      selected: candidates[1],
      skippedCount: 1,
      reason: "fallback_selected",
    });
    expect(candidates.map((candidate) => candidate.adapterType)).toEqual([
      "claude_local",
      "codex_local",
    ]);
  });

  it("filters unhealthy candidates and non-free candidates below the default headroom floor", () => {
    const candidates: AdapterCandidate[] = [
      healthyCandidate({ adapterType: "unhealthy", model: "high-headroom", healthy: false, remainingHeadroomPct: 100 }),
      healthyCandidate({ adapterType: "low", model: "low-headroom", remainingHeadroomPct: 4.99 }),
      healthyCandidate({ adapterType: "threshold", model: "at-floor", remainingHeadroomPct: 5 }),
    ];

    const result = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates,
    });

    expect(result.selected).toBe(candidates[2]);
    expect(result.skippedCount).toBe(2);
    expect(result.reason).toBe("fallback_selected");
  });

  it("applies a custom headroom floor only to non-free candidates", () => {
    const candidates: AdapterCandidate[] = [
      healthyCandidate({ adapterType: "cloud", model: "paid", remainingHeadroomPct: 20 }),
      healthyCandidate({ adapterType: "local", model: "free", remainingHeadroomPct: 0, isFreeLocal: true }),
    ];

    const result = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates,
      minHeadroomPct: 25,
    });

    expect(result.selected).toBe(candidates[1]);
    expect(result.skippedCount).toBe(1);
  });

  it("prioritizes free local candidates only when preferFreeLocal is true", () => {
    const candidates: AdapterCandidate[] = [
      healthyCandidate({ adapterType: "alpha_cloud", model: "paid", remainingHeadroomPct: 95 }),
      healthyCandidate({ adapterType: "zeta_local", model: "free", remainingHeadroomPct: 60, isFreeLocal: true }),
    ];

    const preferred = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates,
      preferFreeLocal: true,
    });
    const unpreferred = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates,
      preferFreeLocal: false,
    });

    expect(preferred.selected).toBe(candidates[1]);
    expect(preferred.skippedCount).toBe(0);
    expect(unpreferred.selected).toBe(candidates[0]);
    expect(unpreferred.skippedCount).toBe(0);
  });

  it("sorts by descending headroom and breaks ties by adapter type then model", () => {
    const candidates: AdapterCandidate[] = [
      healthyCandidate({ adapterType: "aardvark", model: "low-headroom", remainingHeadroomPct: 10 }),
      healthyCandidate({ adapterType: "zeta", model: "a", remainingHeadroomPct: 95 }),
      healthyCandidate({ adapterType: "alpha", model: "z", remainingHeadroomPct: 95 }),
      healthyCandidate({ adapterType: "alpha", model: "a", remainingHeadroomPct: 95 }),
    ];

    const result = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates,
    });

    expect(result.selected).toBe(candidates[3]);
    expect(result.skippedCount).toBe(0);
    expect(result.reason).toBe("fallback_selected");
  });

  it("returns null with no_eligible_fallback when every candidate is filtered out", () => {
    const result = selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates: [
        healthyCandidate({ adapterType: "failed_local", model: "same-adapter", remainingHeadroomPct: 100 }),
        healthyCandidate({ adapterType: "unhealthy", model: "unhealthy", healthy: false, remainingHeadroomPct: 100 }),
        healthyCandidate({ adapterType: "cloud", model: "insufficient", remainingHeadroomPct: 9 }),
      ],
      minHeadroomPct: 10,
    });

    expect(result).toEqual({
      selected: null,
      skippedCount: 3,
      reason: "no_eligible_fallback",
    });
  });

  it("returns null with zero skipped candidates for an empty candidate list", () => {
    expect(selectNextFallbackAdapter({
      failedAdapterType: "failed_local",
      candidates: [],
    })).toEqual({
      selected: null,
      skippedCount: 0,
      reason: "no_eligible_fallback",
    });
  });
});
