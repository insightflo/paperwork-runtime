import { describe, expect, it } from "vitest";
import { awaitPiChildProcessOrFuseSettlement } from "./execute-child-settlement.js";

describe("awaitPiChildProcessOrFuseSettlement", () => {
  it("returns a bounded synthetic fuse result when inherited pipes keep close pending", async () => {
    const startedAt = performance.now();
    const result = await awaitPiChildProcessOrFuseSettlement({
      childPromise: new Promise(() => {}),
      fuseAbort: Promise.resolve(),
      settleShutdown: async () => ({
        errors: [],
        terminatedPids: [123],
        elapsedMs: 10,
        complete: false,
        bounded: true,
        survivors: 1,
      }),
      pid: () => 123,
      startedAtMs: () => 5_000,
    });

    expect(result).toMatchObject({
      exitCode: null,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      pid: 123,
      startedAt: new Date(5_000).toISOString(),
    });
    expect(performance.now() - startedAt).toBeLessThan(500);
  });
  it("preserves the bounded output snapshot in the synthetic fuse result", async () => {
    const result = await awaitPiChildProcessOrFuseSettlement({
      childPromise: new Promise(() => {}),
      fuseAbort: Promise.resolve(),
      settleShutdown: async () => null,
      pid: () => 123,
      startedAtMs: () => 5_000,
      output: () => ({ stdout: "pre-fuse stdout\n", stderr: "pre-fuse stderr\n" }),
    });

    expect(result.stdout).toBe("pre-fuse stdout\n");
    expect(result.stderr).toBe("pre-fuse stderr\n");
  });

});
