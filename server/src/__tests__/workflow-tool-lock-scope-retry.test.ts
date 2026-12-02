import { describe, expect, it } from "vitest";

import { runWorkflowToolLockScopeWithRetry } from "../services/workflow/workflow-tool-lock-scope.js";

function lockNotAvailable(): Error & { code: string } {
  return Object.assign(new Error("lock not available"), { code: "55P03" });
}

async function captureSleeps(): Promise<{ sleeps: number[]; sleep: (ms: number) => Promise<void> }> {
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms) => { sleeps.push(ms); } };
}

describe("runWorkflowToolLockScopeWithRetry", () => {
  it("retries transient 55P03 lock contention before owner work starts", async () => {
    const { sleeps, sleep } = await captureSleeps();
    let calls = 0;
    const result = await runWorkflowToolLockScopeWithRetry(async () => {
      calls += 1;
      if (calls < 3) throw lockNotAvailable();
      return "locked";
    }, { sleep, random: () => 0.5 });

    expect(result).toBe("locked");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([25, 50]);
  });

  it("recognizes 55P03 through the error cause chain", async () => {
    const { sleep } = await captureSleeps();
    let calls = 0;
    const result = await runWorkflowToolLockScopeWithRetry(async () => {
      calls += 1;
      if (calls === 1) throw new Error("driver wrapper", { cause: lockNotAvailable() });
      return "recovered";
    }, { sleep, random: () => 0.5 });

    expect(result).toBe("recovered");
    expect(calls).toBe(2);
  });

  it("fails closed with the original error when the bounded retry budget is exhausted", async () => {
    const { sleeps, sleep } = await captureSleeps();
    const finalError = lockNotAvailable();
    let calls = 0;
    await expect(runWorkflowToolLockScopeWithRetry(async () => {
      calls += 1;
      throw finalError;
    }, { sleep, random: () => 0.5 })).rejects.toBe(finalError);

    expect(calls).toBe(3);
    expect(sleeps).toEqual([25, 50]);
  });

  it("never retries after owner work has started, even for 55P03", async () => {
    const { sleeps, sleep } = await captureSleeps();
    const failure = lockNotAvailable();
    let calls = 0;
    await expect(runWorkflowToolLockScopeWithRetry(async (markWorkStarted) => {
      calls += 1;
      markWorkStarted();
      throw failure;
    }, { sleep, random: () => 0.5 })).rejects.toBe(failure);

    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("does not retry unrelated errors", async () => {
    const { sleeps, sleep } = await captureSleeps();
    const failure = Object.assign(new Error("duplicate key"), { code: "23505" });
    let calls = 0;
    await expect(runWorkflowToolLockScopeWithRetry(async () => {
      calls += 1;
      throw failure;
    }, { sleep, random: () => 0.5 })).rejects.toBe(failure);

    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
