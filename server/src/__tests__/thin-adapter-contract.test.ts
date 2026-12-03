import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { AdapterInvocationMeta, ThinAdapterExecutionContext } from "@paperclipai/adapter-utils";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";
import { runningProcesses } from "../adapters/index.js";
import { prepareHeartbeatAdapterExecution } from "../services/heartbeat-execution-prepare.js";
import {
  createStubRunEnv,
  getAdapterModule,
  isPidAlive,
  LOCAL_CLI_ADAPTER_SPECS,
  makeContractTempDir,
  readSpawnCount,
  stubCliPath,
  verifySessionCodecMatrix,
  waitForJsonFile,
  type AdapterContractSpec,
} from "./helpers/thin-adapter-fixtures.js";

const tempDirs: string[] = [];
const activeRunIds = new Set<string>();
const stubCommand = stubCliPath();

async function makeTempDir(): Promise<string> {
  const dir = await makeContractTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const runId of activeRunIds) runningProcesses.delete(runId);
  activeRunIds.clear();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function buildContext(input: {
  spec: AdapterContractSpec;
  runId: string;
  cwd: string;
  env: Record<string, string>;
  sessionId?: string | null;
  extraArgs?: readonly string[];
  signal?: AbortSignal;
  onActivity?: (signal?: string) => void | Promise<void>;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  onMeta?: (meta: AdapterInvocationMeta) => Promise<void>;
  onSpawn?: (meta: { pid: number; startedAt: string }) => Promise<void>;
}): ThinAdapterExecutionContext {
  return {
    runId: input.runId,
    agent: { id: "agent-contract-1", companyId: "company-contract-1", name: "Contract Worker", adapterType: input.spec.type, adapterConfig: {} },
    runtime: {
      sessionId: input.sessionId ?? null,
      sessionParams: input.sessionId ? { sessionId: input.sessionId, cwd: input.cwd } : null,
      sessionDisplayId: input.sessionId ?? null,
      taskKey: "contract:test",
    },
    config: {
      command: stubCommand,
      cwd: input.cwd,
      model: input.spec.model,
      promptTemplate: "Run contract test.",
      env: input.env,
      extraArgs: input.extraArgs ? [...input.extraArgs] : undefined,
      timeoutSec: 15,
      graceSec: 1,
    },
    context: { taskId: "issue-contract-1" },
    authToken: "contract-jwt-secret-token",
    signal: input.signal,
    onLog: input.onLog ?? (async () => {}),
    onActivity: input.onActivity,
    onMeta: input.onMeta,
    onSpawn: input.onSpawn,
  };
}

describe("P0-60 5-adapter common contract matrix", () => {
  describe.each(LOCAL_CLI_ADAPTER_SPECS)("$type", (spec) => {
    it("dim 2: isolates cwd, injects Paperclip env, strips nesting vars, and redacts secrets in onMeta", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "env_dump");
      const savedRunId = process.env.PAPERCLIP_RUN_ID;
      const savedClaudeCode = process.env.CLAUDECODE;
      process.env.PAPERCLIP_RUN_ID = "stale-parent-run";
      process.env.CLAUDECODE = "1";

      let metaEnv: Record<string, string> | undefined;
      try {
        const result = await getAdapterModule(spec.type).execute(buildContext({
          spec, runId: `contract-env-${spec.type}`, cwd, env,
          extraArgs: spec.stripsReservedArgs ? spec.reservedExtraArgs : ["--custom-ok", "1"],
          onMeta: async (meta) => { metaEnv = meta.env; },
        }));
        expect(result.exitCode).toBe(0);
      } finally {
        if (savedRunId === undefined) delete process.env.PAPERCLIP_RUN_ID;
        else process.env.PAPERCLIP_RUN_ID = savedRunId;
        if (savedClaudeCode === undefined) delete process.env.CLAUDECODE;
        else process.env.CLAUDECODE = savedClaudeCode;
      }

      const dump = await waitForJsonFile<{ cwd: string; env: Record<string, string>; argv: string[] }>(env.STUB_DUMP_FILE!);
      expect(await fs.realpath(dump.cwd)).toBe(await fs.realpath(cwd));
      expect(dump.env.PAPERCLIP_RUN_ID).toBe(`contract-env-${spec.type}`);
      expect(dump.env.PAPERCLIP_API_KEY).toBe("contract-jwt-secret-token");
      expect(dump.env.CUSTOM_SAFE_VAR).toBe("safe-value");
      expect(dump.env.CLAUDECODE).toBeUndefined();
      expect(metaEnv?.CUSTOM_SECRET_TOKEN).not.toBe("top-secret-token-value");
      expect(metaEnv?.PAPERCLIP_API_KEY).not.toBe("contract-jwt-secret-token");
      if (spec.supportsPreparedExecution) {
        expect(metaEnv?.CUSTOM_SECRET_TOKEN).toBe("***REDACTED***");
        expect(metaEnv?.PAPERCLIP_API_KEY).toBe("***REDACTED***");
      }
      expect(dump.argv).toContain("--custom-ok");
      if (spec.stripsReservedArgs) {
        expect(dump.argv).not.toContain("evil-model");
        expect(dump.argv).not.toContain("evil-sess");
      }
    });

    it("dim 3a/3d: maps exit 0 usage, summary, provider/model, and non-zero crash with 1 spawn", async () => {
      const root = await makeTempDir();
      const happyEnv = await createStubRunEnv(root, spec.type, "happy");
      const adapter = getAdapterModule(spec.type);
      const happy = await adapter.execute(buildContext({ spec, runId: `contract-happy-${spec.type}`, cwd: happyEnv.cwd, env: happyEnv.env }));
      expect(happy.exitCode).toBe(0);
      expect(happy.usage).toMatchObject(spec.expectedUsage);
      expect(happy.summary).toBe(spec.expectedSummary);
      if (spec.expectedProvider) expect(happy.provider).toBe(spec.expectedProvider);
      if (spec.expectedCostUsd !== null) expect(happy.costUsd).toBe(spec.expectedCostUsd);
      expect(await readSpawnCount(happyEnv.env.STUB_SPAWN_COUNT_FILE!)).toBe(1);

      const crashEnv = await createStubRunEnv(root, spec.type, "crash");
      const crashed = await adapter.execute(buildContext({ spec, runId: `contract-crash-${spec.type}`, cwd: crashEnv.cwd, env: crashEnv.env }));
      expect(crashed.exitCode).toBe(2);
      expect(crashed.errorMessage).toBeTruthy();
      expect(await readSpawnCount(crashEnv.env.STUB_SPAWN_COUNT_FILE!)).toBe(1);
    });

    it("dim 4: round-trips sessionCodec cleanly without throwing on malformed inputs", async () => {
      const codec = getAdapterModule(spec.type).sessionCodec!;
      expect(codec).toBeDefined();
      const root = await makeTempDir();
      const matrix = verifySessionCodecMatrix(codec, root);
      expect(matrix.canonical).toEqual({ sessionId: "sess-123", cwd: root });
      expect(matrix.roundTripped).toEqual({ sessionId: "sess-123", cwd: root });
      expect(matrix.snake).toEqual({ sessionId: "sess-snake", cwd: root });
      expect(matrix.display).toBe("sess-123");
      expect(matrix.nullDeserialize).toBeNull();
      expect(matrix.primitiveDeserialize).toBeNull();
      expect(matrix.arrayDeserialize).toBeNull();
      expect(matrix.emptySerialize).toBeNull();
      expect(matrix.nullDisplay).toBeNull();
    });

    it("dim 5a (P1-9): kills root + grandchild and clears runningProcesses on escalation", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "grandchild");
      env.STUB_IGNORE_SIGTERM = "1";
      const runId = `contract-reap-${spec.type}`;
      activeRunIds.add(runId);

      let spawnedPid: number | null = null;
      const execPromise = getAdapterModule(spec.type).execute(buildContext({
        spec, runId, cwd, env, onSpawn: async (meta) => { spawnedPid = meta.pid; },
      }));

      const pids = await waitForJsonFile<{ rootPid: number; grandchildPid: number }>(env.STUB_PID_FILE!);
      expect(spawnedPid).toBe(pids.rootPid);
      const tracked = runningProcesses.get(runId);
      expect(tracked?.child.pid).toBe(pids.rootPid);
      terminateChildProcessWithEscalation(tracked!.child, 0.2);

      await execPromise;
      await new Promise((r) => setTimeout(r, 80));
      expect(runningProcesses.has(runId)).toBe(false);
      expect(isPidAlive(pids.rootPid)).toBe(false);
      expect(isPidAlive(pids.grandchildPid)).toBe(false);
    }, 10_000);
  });

  describe.each(LOCAL_CLI_ADAPTER_SPECS.filter((s) => s.supportsChunkActivity))("dim 1: onActivity chunk liveness ($type)", (spec) => {
    it("throttles stdout/stderr chunk signals within 5s window without dropping logs", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "chunks");
      const activitySignals: string[] = [];
      const logs: Array<{ stream: string; chunk: string }> = [];
      const result = await getAdapterModule(spec.type).execute(buildContext({
        spec, runId: `contract-chunks-${spec.type}`, cwd, env,
        onActivity: (signal) => { if (signal) activitySignals.push(signal); },
        onLog: async (stream, chunk) => { logs.push({ stream, chunk }); },
      }));

      const chunkSignals = activitySignals.filter((s) => s === "stdout_chunk" || s === "stderr_chunk");
      expect(result.exitCode).toBe(0);
      expect(chunkSignals).toHaveLength(1);
      expect(logs.filter((l) => l.stream === "stderr").map((l) => l.chunk).join("")).toContain("chunk-err-two");
      expect(logs.filter((l) => l.stream === "stdout").map((l) => l.chunk).join("")).toContain(spec.expectedSummary);
    });
  });

  describe.each(LOCAL_CLI_ADAPTER_SPECS.filter((s) => s.supportsSingleSpawnUnknownSession))("dim 3b/5b: unknown_session & AbortSignal ($type)", (spec) => {
    it("returns typed unknown_session on single spawn without internal retry", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "unknown_session");
      const result = await getAdapterModule(spec.type).execute(buildContext({
        spec, runId: `contract-unknown-${spec.type}`, cwd, env, sessionId: "stale-sess",
      }));
      expect(result.exitCode).not.toBe(0);
      expect(result.errorCode).toBe("unknown_session");
      expect(result.clearSession).toBe(true);
      expect(await readSpawnCount(env.STUB_SPAWN_COUNT_FILE!)).toBe(1);
    });

    it("aborts root + grandchild cleanly via ctx.signal.abort() (P1-9)", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "grandchild");
      const controller = new AbortController();
      const runId = `contract-abort-${spec.type}`;
      activeRunIds.add(runId);

      const execPromise = getAdapterModule(spec.type).execute(buildContext({ spec, runId, cwd, env, signal: controller.signal }));
      const pids = await waitForJsonFile<{ rootPid: number; grandchildPid: number }>(env.STUB_PID_FILE!);
      controller.abort();
      await execPromise;
      await new Promise((r) => setTimeout(r, 80));
      expect(runningProcesses.has(runId)).toBe(false);
      expect(isPidAlive(pids.rootPid)).toBe(false);
      expect(isPidAlive(pids.grandchildPid)).toBe(false);
    });
  });

  describe.each(LOCAL_CLI_ADAPTER_SPECS.filter((s) => s.supportsPreparedExecution))("dim 2c/3c: preparedExecution & overload ($type)", (spec) => {
    it("consumes runtime-prepared cwd, env, prompt, and resumeSessionId", async () => {
      const root = await makeTempDir();
      const { cwd, env } = await createStubRunEnv(root, spec.type, "env_dump");
      const runId = `contract-prepared-${spec.type}`;
      const prepared = await prepareHeartbeatAdapterExecution({
        adapterType: spec.type, runId,
        agent: { id: "agent-contract-1", companyId: "company-contract-1", name: "Contract Worker", adapterType: spec.type, adapterConfig: {} },
        runtime: { sessionId: "sess-prepared", sessionParams: { sessionId: "sess-prepared", cwd }, sessionDisplayId: "sess-prepared", taskKey: "contract:prepared" },
        config: { command: stubCommand, cwd, model: spec.model, promptTemplate: "Prepared hello.", env },
        context: { taskId: "issue-prep-1" }, authToken: "prep-secret-token",
      });
      let metaPrompt = "";
      const result = await getAdapterModule(spec.type).execute({
        ...buildContext({ spec, runId, cwd, env }),
        preparedExecution: prepared,
        onMeta: async (meta) => { metaPrompt = meta.prompt ?? ""; },
      });
      expect(result.exitCode).toBe(0);
      expect(metaPrompt).toContain("Prepared hello.");
      const dump = await waitForJsonFile<{ env: Record<string, string>; argv: string[] }>(env.STUB_DUMP_FILE!);
      expect(dump.env.PAPERCLIP_TASK_ID).toBe("issue-prep-1");
      expect(dump.env.PAPERCLIP_API_KEY).toBe("prep-secret-token");
      expect(dump.argv).toContain("sess-prepared");
    });

    if (spec.supportsTypedOverload) {
      it("returns typed provider_overloaded + httpStatus without internal retry", async () => {
        const root = await makeTempDir();
        const { cwd, env } = await createStubRunEnv(root, spec.type, "overload");
        const result = await getAdapterModule(spec.type).execute(buildContext({ spec, runId: `contract-overload-${spec.type}`, cwd, env }));
        expect(result.errorCode).toBe("provider_overloaded");
        expect(result.errorMeta).toMatchObject({ httpStatus: 529 });
        expect(await readSpawnCount(env.STUB_SPAWN_COUNT_FILE!)).toBe(1);
      });
    }
  });
});
