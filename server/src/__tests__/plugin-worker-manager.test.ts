import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  appendStderrExcerpt,
  createPluginWorkerHandle,
  formatWorkerFailureMessage,
  type PluginWorkerHandle,
  type WorkerStartOptions,
} from "../services/plugin-worker-manager.js";

describe("plugin-worker-manager stderr failure context", () => {
  it("appends worker stderr context to failure messages", () => {
    expect(
      formatWorkerFailureMessage(
        "Worker process exited (code=1, signal=null)",
        "TypeError: Unknown file extension \".ts\"",
      ),
    ).toBe(
      "Worker process exited (code=1, signal=null)\n\nWorker stderr:\nTypeError: Unknown file extension \".ts\"",
    );
  });

  it("does not duplicate stderr that is already present", () => {
    const message = [
      "Worker process exited (code=1, signal=null)",
      "",
      "Worker stderr:",
      "TypeError: Unknown file extension \".ts\"",
    ].join("\n");

    expect(
      formatWorkerFailureMessage(message, "TypeError: Unknown file extension \".ts\""),
    ).toBe(message);
  });

  it("keeps only the latest stderr excerpt", () => {
    let excerpt = "";
    excerpt = appendStderrExcerpt(excerpt, "first line");
    excerpt = appendStderrExcerpt(excerpt, "second line");

    expect(excerpt).toContain("first line");
    expect(excerpt).toContain("second line");

    excerpt = appendStderrExcerpt(excerpt, "x".repeat(9_000));

    expect(excerpt).not.toContain("first line");
    expect(excerpt).not.toContain("second line");
    expect(excerpt.length).toBeLessThanOrEqual(8_000);
  });
});


const workerEntrypoint = fileURLToPath(new URL("./fixtures/plugin-job-rpc-worker.cjs", import.meta.url));

function workerOptions(autoRestart: boolean): WorkerStartOptions {
  return {
    entrypointPath: workerEntrypoint,
    manifest: {} as never,
    config: {},
    instanceInfo: { instanceId: "test", hostVersion: "1" },
    apiVersion: 1,
    hostHandlers: {},
    autoRestart,
  };
}

async function waitForStatus(handle: PluginWorkerHandle, expected: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (handle.status !== expected) {
    if (Date.now() >= deadline) throw new Error(`worker did not reach ${expected}; status=${handle.status}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("plugin-worker-manager runtime-shutdown exits", () => {
  it.each(["SIGTERM", "SIGINT"] as const)("treats worker %s during runtime shutdown as intentional", async (signal) => {
    let runtimeShuttingDown = false;
    const handle = createPluginWorkerHandle(
      `shutdown-${signal}`,
      workerOptions(true),
      () => true,
      () => runtimeShuttingDown,
    );
    try {
      await handle.start();
      runtimeShuttingDown = true;
      const pid = handle.diagnostics().pid;
      expect(pid).not.toBeNull();
      process.kill(pid!, signal);

      await waitForStatus(handle, "stopped");

      expect(handle.diagnostics()).toMatchObject({
        pid: null,
        consecutiveCrashes: 0,
        totalCrashes: 0,
        nextRestartAt: null,
      });
    } finally {
      await handle.stop().catch(() => undefined);
    }
  });

  it("still counts worker SIGTERM outside runtime shutdown as a crash", async () => {
    const handle = createPluginWorkerHandle(
      "unexpected-sigterm",
      workerOptions(false),
      () => true,
      () => false,
    );
    try {
      await handle.start();
      const pid = handle.diagnostics().pid;
      expect(pid).not.toBeNull();
      process.kill(pid!, "SIGTERM");

      await waitForStatus(handle, "crashed");

      expect(handle.diagnostics()).toMatchObject({
        pid: null,
        consecutiveCrashes: 1,
        totalCrashes: 1,
      });
    } finally {
      await handle.stop().catch(() => undefined);
    }
  });
});
