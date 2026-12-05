import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHeartbeatScheduler } from "../services/heartbeat-scheduler.js";
import {
  PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV,
  resolveQueuePromotionIntervalMs,
} from "../services/heartbeat-scheduler-promotion.js";
import { runtimeExecutionLifecycle } from "../services/runtime-execution-lifecycle.js";

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

function createHeartbeatStub(overrides: Partial<Parameters<typeof createHeartbeatScheduler>[0]["heartbeat"]> = {}) {
  return {
    tickTimers: vi.fn(async () => ({ enqueued: 0 })),
    reapOrphanedRuns: vi.fn(async () => ({ reaped: 0, runIds: [] })),
    reapStaleBusyMissionRuntimes: vi.fn(async () => undefined),
    reapStalledIssueExecutionLocks: vi.fn(async () => undefined),
    resumeQueuedRuns: vi.fn(async () => ({ resumed: 0, runIds: [] })),
    ...overrides,
  };
}

describe("resolveQueuePromotionIntervalMs", () => {
  it("defaults to 15s, disables on 0, clamps [5s, 300s], and warns on invalid env", () => {
    const logger = { warn: vi.fn() };
    expect(resolveQueuePromotionIntervalMs(undefined, undefined, logger)).toBe(15_000);
    expect(resolveQueuePromotionIntervalMs(undefined, "0", logger)).toBe(0);
    expect(resolveQueuePromotionIntervalMs(undefined, "1200", logger)).toBe(5_000);
    expect(resolveQueuePromotionIntervalMs(undefined, "999999", logger)).toBe(300_000);
    expect(resolveQueuePromotionIntervalMs(undefined, "-5", logger)).toBe(15_000);
    expect(resolveQueuePromotionIntervalMs(undefined, "abc", logger)).toBe(15_000);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(resolveQueuePromotionIntervalMs(0, undefined, logger)).toBe(0);
    expect(resolveQueuePromotionIntervalMs(2_000, undefined, logger)).toBe(5_000);
  });
});

describe("heartbeat scheduler promote lane", () => {
  const originalEnv = process.env[PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV];

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env[PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalEnv === undefined) delete process.env[PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV];
    else process.env[PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV] = originalEnv;
  });

  it("does not duplicate t=0 resumeQueuedRuns and promotes every 15s thereafter", async () => {
    const heartbeat = createHeartbeatStub();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createHeartbeatScheduler({
      heartbeat,
      logger,
      timerIntervalMs: 30_000,
      recoveryIntervalMs: 300_000,
    });

    scheduler.start();
    await flushMicrotasks();
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it("skips overlapping promotion ticks and releases after watchdog timeout", async () => {
    let resolveFirst!: () => void;
    const firstPromote = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const heartbeat = createHeartbeatStub({
      resumeQueuedRuns: vi.fn()
        .mockImplementationOnce(async () => ({ resumed: 0, runIds: [] }))
        .mockImplementationOnce(() => firstPromote.then(() => ({ resumed: 1, runIds: ["r1"] })))
        .mockImplementation(async () => ({ resumed: 0, runIds: [] })),
    });
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createHeartbeatScheduler({
      heartbeat,
      logger,
      timerIntervalMs: 60_000,
      recoveryIntervalMs: 300_000,
      queuePromotionIntervalMs: 15_000,
    });

    scheduler.start();
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(2);

    // Next 15s tick overlaps while first promote is still pending (watchdog is 30s).
    await vi.advanceTimersByTimeAsync(15_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "Skipping heartbeat queue promotion because the previous tick is still running",
    );

    // Advance past 30s watchdog (15s + 30s = 45s) to release lane, then next 15s tick proceeds.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Heartbeat promote lane exceeded"),
    );
    await vi.advanceTimersByTimeAsync(14_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(3);

    resolveFirst();
    scheduler.stop();
    await scheduler.drain();
  });

  it("suppresses promotion when runtimeExecutionLifecycle.shutdownState() is active (#623)", async () => {
    vi.spyOn(runtimeExecutionLifecycle, "shutdownState").mockReturnValue({
      signal: "SIGTERM",
      startedAt: new Date(),
    });
    const heartbeat = createHeartbeatStub();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createHeartbeatScheduler({
      heartbeat,
      logger,
      timerIntervalMs: 60_000,
      recoveryIntervalMs: 300_000,
    });

    scheduler.start();
    await flushMicrotasks();
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(1);

    scheduler.stop();
    await scheduler.drain();
  });

  it("can be disabled via PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS=0 and stops/drains cleanly", async () => {
    process.env[PAPERWORK_QUEUE_PROMOTION_INTERVAL_MS_ENV] = "0";
    const heartbeat = createHeartbeatStub();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createHeartbeatScheduler({
      heartbeat,
      logger,
      timerIntervalMs: 60_000,
      recoveryIntervalMs: 300_000,
    });

    scheduler.start();
    await flushMicrotasks();
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(heartbeat.resumeQueuedRuns).toHaveBeenCalledTimes(1);

    scheduler.stop();
    await scheduler.drain();
  });
});
