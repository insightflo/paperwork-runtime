import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSelfSchedulingLane } from "../services/workflow/automatic-lane.js";


const trackTask = <T>(task: Promise<T>): Promise<T> => task;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("createSelfSchedulingLane", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not re-enter while a run is pending and schedules the next run only after completion", async () => {
    const first = deferred<void>();
    const run = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(undefined);
    const onError = vi.fn();
    const lane = createSelfSchedulingLane({
      intervalMs: 1_000,
      initialDelayMs: 100,
      isCurrent: () => true,
      trackTask,
      run,
      onError,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    lane.stop();
  });

  it("stop prevents a scheduled lane from firing again", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const lane = createSelfSchedulingLane({
      intervalMs: 1_000,
      initialDelayMs: 100,
      isCurrent: () => true,
      trackTask,
      run,
      onError: vi.fn(),
    });

    lane.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("reports an unexpected failure and still schedules the next bounded run", async () => {
    const failure = new Error("boom");
    const run = vi.fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(undefined);
    const onError = vi.fn();
    const lane = createSelfSchedulingLane({
      intervalMs: 1_000,
      initialDelayMs: 100,
      isCurrent: () => true,
      trackTask,
      run,
      onError,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(onError).toHaveBeenCalledWith(failure);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    lane.stop();
  });
});
