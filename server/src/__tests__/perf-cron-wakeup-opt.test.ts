import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { claimDueSchedules, createScheduler } from "../services/scheduler/cron-wakeup.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flushPromises() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe("perf cron wakeup optimization", () => {
  afterEach(() => vi.useRealTimers());

  it("updates multiple claimed schedules' next runs with one batched DB statement", async () => {
    const rows = [
      {
        id: "schedule-1",
        company_id: "company-1",
        agent_id: "agent-1",
        mission_id: "mission-1",
        cron_expression: "* * * * *",
        timezone: "UTC",
      },
      {
        id: "schedule-2",
        company_id: "company-1",
        agent_id: "agent-2",
        mission_id: null,
        cron_expression: "*/5 * * * *",
        timezone: "UTC",
      },
    ];
    const execute = vi.fn()
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    const db = { execute } as unknown as Db;

    await expect(claimDueSchedules(db)).resolves.toEqual([
      { id: "schedule-1", agentId: "agent-1", missionId: "mission-1" },
      { id: "schedule-2", agentId: "agent-2", missionId: null },
    ]);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("skips overlapping automatic poll ticks while the previous claim is still in flight", async () => {
    vi.useFakeTimers();
    const firstClaim = deferred<unknown>();
    const execute = vi.fn()
      .mockImplementationOnce(() => firstClaim.promise)
      .mockResolvedValue([]);
    const db = { execute } as unknown as Db;
    const enqueueWakeup = vi.fn(async () => undefined);
    const scheduler = createScheduler(db, { heartbeat: { enqueueWakeup } });

    scheduler.start();
    await flushPromises();
    expect(execute).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(execute).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(execute).toHaveBeenCalledTimes(1);

    firstClaim.resolve([]);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(execute).toHaveBeenCalledTimes(2);

    scheduler.stop();
    await scheduler.drain();
  });
});
