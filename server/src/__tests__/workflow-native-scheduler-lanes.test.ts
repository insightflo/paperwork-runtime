import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNativeWorkflowScheduler } from "../services/workflow/native-scheduler.js";

const idleToolResult = {
  claimedCount: 0,
  executedCount: 0,
  failedCount: 0,
  skippedCount: 0,
};

const idleResumeResult = {
  claimedCount: 0,
  acceptedCount: 0,
  completedCount: 0,
  blockedCount: 0,
  cancelledCount: 0,
  failedCount: 0,
  skippedCount: 0,
};

describe("native workflow scheduler bounded auxiliary lanes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes bounded batch sizes to tool-step and resume dispatchers", async () => {
    const dispatchQueuedToolSteps = vi.fn().mockResolvedValue(idleToolResult);
    const dispatchResumeWork = vi.fn().mockResolvedValue(idleResumeResult);
    const scheduler = createNativeWorkflowScheduler({
      db: {} as never,
      mode: "active",
      listCandidates: vi.fn().mockResolvedValue([]),
      dispatchQueuedToolSteps,
      dispatchResumeWork,
      toolStepQueueBatchSize: 2,
      resumeDispatchBatchSize: 3,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(dispatchQueuedToolSteps).toHaveBeenCalledWith({} as never, expect.objectContaining({ limit: 2 }));
    expect(dispatchResumeWork).toHaveBeenCalledWith({} as never, expect.objectContaining({ maxItems: 3 }));
    scheduler.stop();
  });

  it("uses conservative default batch bounds when options are omitted", async () => {
    const dispatchQueuedToolSteps = vi.fn().mockResolvedValue(idleToolResult);
    const dispatchResumeWork = vi.fn().mockResolvedValue(idleResumeResult);
    const scheduler = createNativeWorkflowScheduler({
      db: {} as never,
      mode: "active",
      listCandidates: vi.fn().mockResolvedValue([]),
      dispatchQueuedToolSteps,
      dispatchResumeWork,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(dispatchQueuedToolSteps).toHaveBeenCalledWith({} as never, expect.objectContaining({ limit: 5 }));
    expect(dispatchResumeWork).toHaveBeenCalledWith({} as never, expect.objectContaining({ maxItems: 5 }));
    scheduler.stop();
  });
});
