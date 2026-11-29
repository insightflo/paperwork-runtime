// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import {
  LIVE_INVALIDATION_COALESCE_MS,
  createLiveQueryInvalidationBatcher,
  type LiveQueryInvalidationInput,
} from "./live-query-invalidations";

function createQueryClientStub() {
  const invalidations: LiveQueryInvalidationInput[] = [];
  const queryClient = {
    invalidateQueries: (input: LiveQueryInvalidationInput) => {
      invalidations.push(input);
      return Promise.resolve();
    },
    getQueryData: () => ({ cached: true }),
  } as unknown as QueryClient;
  return { queryClient, invalidations };
}

describe("live query invalidation batching", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces repeated keys from a burst into one invalidation", () => {
    vi.useFakeTimers();
    const { queryClient, invalidations } = createQueryClientStub();
    const batcher = createLiveQueryInvalidationBatcher(queryClient);

    for (let index = 0; index < 20; index += 1) {
      batcher.queryClient.invalidateQueries({ queryKey: ["dashboard", "company-1"] });
    }

    expect(invalidations).toHaveLength(0);
    vi.advanceTimersByTime(LIVE_INVALIDATION_COALESCE_MS - 1);
    expect(invalidations).toHaveLength(0);
    vi.advanceTimersByTime(1);

    expect(invalidations).toEqual([{ queryKey: ["dashboard", "company-1"] }]);
    batcher.dispose();
  });

  it("preserves distinct keys once each without resetting the fixed window", () => {
    vi.useFakeTimers();
    const { queryClient, invalidations } = createQueryClientStub();
    const batcher = createLiveQueryInvalidationBatcher(queryClient);

    batcher.queryClient.invalidateQueries({ queryKey: ["dashboard", "company-1"] });
    vi.advanceTimersByTime(100);
    batcher.queryClient.invalidateQueries({ queryKey: ["live-runs", "company-1"] });
    batcher.queryClient.invalidateQueries({ queryKey: ["dashboard", "company-1"] });
    vi.advanceTimersByTime(99);

    expect(invalidations).toHaveLength(0);
    vi.advanceTimersByTime(1);

    expect(invalidations).toEqual([
      { queryKey: ["dashboard", "company-1"] },
      { queryKey: ["live-runs", "company-1"] },
    ]);
    batcher.dispose();
  });

  it("flushes pending invalidations before disposal", () => {
    vi.useFakeTimers();
    const { queryClient, invalidations } = createQueryClientStub();
    const batcher = createLiveQueryInvalidationBatcher(queryClient);

    batcher.queryClient.invalidateQueries({ queryKey: ["sidebar-badges", "company-1"] });
    batcher.dispose();

    expect(invalidations).toEqual([{ queryKey: ["sidebar-badges", "company-1"] }]);
    expect(batcher.pendingCount()).toBe(0);
  });

  it("passes cache reads through immediately", () => {
    const { queryClient, invalidations } = createQueryClientStub();
    const batcher = createLiveQueryInvalidationBatcher(queryClient);

    expect(batcher.queryClient.getQueryData<{ cached: boolean }>(["agents", "company-1"])).toEqual({
      cached: true,
    });
    expect(invalidations).toHaveLength(0);
    batcher.dispose();
  });
});
