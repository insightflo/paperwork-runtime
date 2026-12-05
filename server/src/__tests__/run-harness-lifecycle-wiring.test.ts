import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { createHeartbeatAgentCancellation } from "../services/heartbeat-agent-cancellation.js";
import * as executor from "../services/run-harness-executor.js";
import { fireAndForgetRunHarnessTerminalOutcome } from "../services/run-harness-store.js";

const RUN_ID = "11111111-1111-4111-8111-111111111111";

afterEach(() => {
  executor.abortAllHarnessFanouts("test_cleanup");
  vi.restoreAllMocks();
});

describe("run-harness lifecycle wiring", () => {
  it("mounts /api/heartbeat-runs/:runId/harness/{route,fanout} inside createApp", async () => {
    const storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-harness-app-"));
    try {
      const fakeDb = {
        select: vi.fn(() => {
          const chain: Record<string, any> = {
            from: vi.fn(() => chain),
            where: vi.fn(() => chain),
            orderBy: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (onFulfilled: (v: unknown) => unknown) => Promise.resolve([]).then(onFulfilled),
          };
          return chain;
        }),
        insert: vi.fn(() => ({ values: vi.fn(async () => []) })),
      } as any;

      const app = await createApp(fakeDb, {
        uiMode: "none",
        serverPort: 3100,
        storageService: {} as any,
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        allowedHostnames: ["localhost"],
        bindHost: "127.0.0.1",
        authReady: true,
        companyDeletionEnabled: false,
        localPluginDir: path.join(storageRoot, "plugins"),
      });

      const routeRes = await request(app).post(`/api/heartbeat-runs/${RUN_ID}/harness/route`).send({ taskSummary: "x" });
      const fanoutRes = await request(app).post(`/api/heartbeat-runs/${RUN_ID}/harness/fanout`).send({ slices: [] });
      // Mounted route responds 401 (agent auth required), never 404
      expect(routeRes.status).toBe(401);
      expect(routeRes.body.code).toBe("agent_auth_required");
      expect(fanoutRes.status).toBe(401);
      expect(fanoutRes.body.code).toBe("agent_auth_required");

      await app.runtimeShutdown.drain();
      await app.runtimeShutdown.dispose();
    } finally {
      await fs.rm(storageRoot, { recursive: true, force: true });
    }
  });

  it("aborts active run harness fanouts on cancelRunInternal (stopSingleRun)", async () => {
    const abortSpy = vi.spyOn(executor, "abortRunHarnessFanouts").mockReturnValue(true);
    const run = {
      id: RUN_ID,
      companyId: "comp-1",
      agentId: "agent-1",
      status: "running",
      processPid: null,
      wakeupRequestId: null,
    } as any;

    const cancellation = createHeartbeatAgentCancellation({
      db: {} as any,
      getRun: vi.fn(async () => run),
      setRunStatus: vi.fn(async () => ({ ...run, status: "cancelled" })),
      setTransactionalRunStatus: vi.fn(async () => null),
      publishRunStatus: vi.fn(),
      setWakeupStatus: vi.fn(async () => {}),
      appendRunEvent: vi.fn(async () => {}),
      releaseIssueExecutionAndPromote: vi.fn(async () => undefined),
      finalizeAgentStatus: vi.fn(async () => {}),
      startNextQueuedRunForAgent: vi.fn(async () => undefined),
      terminateRecordedProcess: vi.fn(() => false),
      runningProcesses: { get: () => undefined, delete: () => false },
    });

    await cancellation.cancelRunInternal(RUN_ID, "User cancelled");
    expect(abortSpy).toHaveBeenCalledWith(RUN_ID, "parent_run_cancelled");
  });

  it("aborts in-flight fanouts during server_shutdown and records terminal backprop without throwing", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "run-harness-wire-"));
    try {
      const inserted: unknown[] = [];
      const mockDb = {
        select: vi.fn(() => {
          const chain: Record<string, any> = {
            from: vi.fn(() => chain),
            where: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            then: (onFulfilled: (v: unknown) => unknown) => Promise.resolve([]).then(onFulfilled),
          };
          return chain;
        }),
        insert: vi.fn(() => ({ values: vi.fn(async (v: unknown) => { inserted.push(v); return []; }) })),
      } as any;

      let sliceSignal: AbortSignal | undefined;
      let releaseSlice!: () => void;
      const gate = new Promise<void>((resolve) => { releaseSlice = resolve; });

      const fanoutPromise = executor.executeRunHarnessFanout(
        mockDb,
        {
          run: {
            id: RUN_ID,
            companyId: "22222222-2222-4222-8222-222222222222",
            agentId: "33333333-3333-4333-8333-333333333333",
            contextSnapshot: { paperclipWorkspace: { cwd: tmpRoot, runScratchDir: path.join(tmpRoot, "scratch") } },
          },
          agent: {
            id: "33333333-3333-4333-8333-333333333333",
            companyId: "22222222-2222-4222-8222-222222222222",
            name: "Worker",
            adapterType: "pi_local",
            adapterConfig: { provider: "anthropic", model: "claude-sonnet-4-6" },
            runtimeConfig: { heartbeat: { maxConcurrentRuns: 4 } },
          },
          request: {
            slices: [
              { id: "s1", title: "A", prompt: "p1", writeTargets: ["a.ts"] },
              { id: "s2", title: "B", prompt: "p2", writeTargets: ["b.ts"] },
            ],
          },
        },
        {
          findAdapter: () => ({
            type: "pi_local",
            testEnvironment: vi.fn(),
            execute: async (ctx) => {
              sliceSignal = (ctx as any).signal;
              await gate;
              return { exitCode: 1, signal: "SIGTERM", timedOut: false, errorCode: "aborted", errorMessage: "aborted" };
            },
          }),
        },
      );

      await vi.waitFor(() => expect(sliceSignal).toBeDefined());
      expect(executor.abortAllHarnessFanouts("server_shutdown")).toBe(1);
      expect(sliceSignal!.aborted).toBe(true);
      releaseSlice();
      await fanoutPromise;

      fireAndForgetRunHarnessTerminalOutcome(mockDb, {
        id: RUN_ID,
        companyId: "22222222-2222-4222-8222-222222222222",
        agentId: "33333333-3333-4333-8333-333333333333",
        status: "succeeded",
        errorCode: null,
        resultJson: null,
        contextSnapshot: null,
      });
      await vi.waitFor(() => expect(inserted.length).toBeGreaterThanOrEqual(2));

      // Verify heartbeat.ts and index.ts contain the expected lifecycle hooks
      const hbSrc = await fs.readFile(path.resolve(import.meta.dirname, "../services/heartbeat.ts"), "utf8");
      const indexSrc = await fs.readFile(path.resolve(import.meta.dirname, "../index.ts"), "utf8");
      expect(hbSrc).toContain('abortRunHarnessFanouts(run.id, "parent_run_settled")');
      expect(hbSrc).toContain("context.paperworkRunHarnessDepth = 0");
      expect(hbSrc).toContain("fireAndForgetRunHarnessTerminalOutcome(db, finalizedRun)");
      expect(indexSrc).toContain('abortAllHarnessFanouts("server_shutdown")');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
