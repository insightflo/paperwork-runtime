import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, missions } from "@paperwork/db";
import { makeTurnBudgetContinuationCheckpoint } from "@paperwork/adapter-utils";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { parseObject } from "../adapters/utils.js";
import { TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY, applyAdapterFallbackRuntimeConfig, isValidAdapterFallbackRetryRun, resolveAdapterFallbackAdapterType } from "../services/heartbeat-adapter-fallback.js";
import { TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY } from "../services/heartbeat-retry-context.js";
import { enqueueProcessLossRetry, type HeartbeatRetryEnqueueDeps } from "../services/heartbeat-retry-enqueue.js";
import { resetDevinLocalAvailabilityCacheForTests } from "../services/heartbeat-adapter-routing.js";
import { heartbeatService } from "../services/heartbeat.ts";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  findServerAdapter: vi.fn((type: string) => (type === "devin_local" ? { supportsLocalAgentJwt: false, execute: executeSpy } : undefined)),
  runningProcesses: new Map(),
}));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type RunRow = typeof heartbeatRuns.$inferSelect;
type ExecuteContext = { config: Record<string, unknown>; context?: Record<string, unknown> };

const DEVIN_MODEL = "devin-primary-model";
const FALLBACK_MODEL = "glm-5.3-flash";
const RECOVERY_MODEL = "glm-recovery-model";
const STAMP = TURN_BUDGET_CONTINUATION_FALLBACK_RUN_ID_KEY;
const runRow = (retryOfRunId: string | null) => ({ retryOfRunId }) as RunRow;
const continuationContext = (parentId: string, overrides: Record<string, unknown> = {}) => ({
  wakeReason: "adapter_failed_retry",
  [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: parentId,
  [STAMP]: null,
  ...overrides,
});

describe("turn-budget fallback continuation lineage validity", () => {
  it("(a) cross-adapter fallback continuation keeps adapter/command/provider/model/thinking", () => {
    const run = runRow("run-f1");
    const context = continuationContext("run-f1", {
      [STAMP]: "run-f1", fallbackAdapterType: "pi_local", fallbackCommand: "/usr/local/bin/pi",
      fallbackProvider: "zhipu", fallbackModel: FALLBACK_MODEL, fallbackThinking: "high",
    });
    expect(isValidAdapterFallbackRetryRun({ run, context })).toBe(true);
    expect(resolveAdapterFallbackAdapterType({ run, context, defaultAdapterType: "devin_local" })).toBe("pi_local");
    expect(applyAdapterFallbackRuntimeConfig({
      run, context, config: { command: "/usr/local/bin/devin", provider: "openai", model: DEVIN_MODEL }, defaultAdapterType: "devin_local",
    })).toEqual({ command: "/usr/local/bin/pi", provider: "zhipu", model: FALLBACK_MODEL, thinking: "high", adapterType: "pi_local" });
  });
  it("(b) same-adapter fallback continuation keeps provider/model/thinking on the default command", () => {
    const run = runRow("run-f2");
    const context = continuationContext("run-f2", {
      [STAMP]: "run-f2", fallbackProvider: "zhipu", fallbackModel: FALLBACK_MODEL, fallbackThinking: "high",
    });
    expect(isValidAdapterFallbackRetryRun({ run, context })).toBe(true);
    expect(resolveAdapterFallbackAdapterType({ run, context, defaultAdapterType: "pi_local" })).toBe("pi_local");
    expect(applyAdapterFallbackRuntimeConfig({
      run, context, config: { command: "pi", provider: "zhipu", model: "pi-primary-model", thinking: "low" }, defaultAdapterType: "pi_local",
    })).toEqual({ command: "pi", provider: "zhipu", model: FALLBACK_MODEL, thinking: "high" });
  });
  it("(c) primary-run continuation with only a leftover fallbackOfRunId stays primary", () => {
    const run = runRow("run-p1");
    const context = continuationContext("run-p1", { fallbackOfRunId: "run-p1", fallbackAdapterType: "pi_local", fallbackModel: FALLBACK_MODEL });
    expect(isValidAdapterFallbackRetryRun({ run, context })).toBe(false);
    expect(resolveAdapterFallbackAdapterType({ run, context, defaultAdapterType: "devin_local" })).toBe("devin_local");
    expect(applyAdapterFallbackRuntimeConfig({
      run, context, config: { command: "/usr/local/bin/devin", model: DEVIN_MODEL }, defaultAdapterType: "devin_local",
    })).toEqual({ command: "/usr/local/bin/devin", model: DEVIN_MODEL });
  });
  it("(d) ordinary retry carrying stale fallback fields stays primary", () => {
    for (const wakeReason of ["process_lost_retry", "adapter_failed_retry"]) {
      const run = runRow("run-r1");
      const context = {
        wakeReason, fallbackOfRunId: "run-f9", fallbackAdapterType: "pi_local",
        fallbackModel: FALLBACK_MODEL, fallbackCommand: "/usr/local/bin/pi",
      };
      expect(isValidAdapterFallbackRetryRun({ run, context })).toBe(false);
      expect(resolveAdapterFallbackAdapterType({ run, context, defaultAdapterType: "devin_local" })).toBe("devin_local");
    }
  });
  it("(e) mismatched continuation lineage is rejected while the legacy fallback form is kept", () => {
    const stampMismatch = continuationContext("run-x", { [STAMP]: "run-other", fallbackModel: FALLBACK_MODEL });
    expect(isValidAdapterFallbackRetryRun({ run: runRow("run-x"), context: stampMismatch })).toBe(false);
    const ofRunIdMismatch = continuationContext("run-y", { [STAMP]: "run-x", fallbackModel: FALLBACK_MODEL });
    expect(isValidAdapterFallbackRetryRun({ run: runRow("run-x"), context: ofRunIdMismatch })).toBe(false);
    const legacyForm = { wakeReason: "adapter_fallback", fallbackOfRunId: "run-x", fallbackModel: FALLBACK_MODEL };
    expect(isValidAdapterFallbackRetryRun({ run: runRow("run-x"), context: legacyForm })).toBe(true);
    expect(isValidAdapterFallbackRetryRun({ run: runRow("run-other"), context: legacyForm })).toBe(false);
  });
});

const tempDirs: string[] = [];

async function seed(db: Db, agent: "devin" | "pi", originKind?: string) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const prefix = `TBF${companyId.replace(/-/g, "").slice(0, 3).toUpperCase()}`;
  await db.insert(companies).values({ id: companyId, name: "TBF Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "TBF Agent", role: "engineer", status: "active",
    adapterType: agent === "devin" ? "devin_local" : "pi_local",
    adapterConfig: agent === "devin" ? { model: DEVIN_MODEL, devinLocal: { command: "/bin/echo" }, fallback: { order: [{ adapterType: "pi_local", model: FALLBACK_MODEL }] } }
      : { command: "pi", provider: "zhipu", model: "pi-primary-model", recoveryModel: RECOVERY_MODEL, fallback: { order: [{ provider: "zhipu", model: FALLBACK_MODEL }] } },
    runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "TBF mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "TBF issue", status: "todo", assigneeAgentId: agentId,
    identifier: `${prefix}-1`, ...(originKind ? { originKind } : {}),
  });
  return { companyId, agentId, missionId, issueId };
}

async function writeSessionFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-tbf-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, [JSON.stringify({ type: "session", id: "s1" }), JSON.stringify({ type: "message", id: "m0", role: "user" })].join("\n"), "utf8");
  return { dir, file };
}

function adapterWorkspaceCwd(input: ExecuteContext) {
  const context = input.context ?? {};
  const workspace = typeof context.paperclipWorkspace === "object" && context.paperclipWorkspace !== null
    ? context.paperclipWorkspace as Record<string, unknown> : {};
  return typeof workspace.cwd === "string" && workspace.cwd.length > 0 ? workspace.cwd : "/tmp";
}

const configTarget = (ctx: ExecuteContext) => ({ provider: String(ctx.config.provider ?? "test"), model: String(ctx.config.model ?? "test-model") });
const lengthResult = (ctx: ExecuteContext) => ({
  ...successfulAdapterResult(), exitCode: 1, errorCode: "output_length_exceeded", errorMessage: "output truncated", ...configTarget(ctx),
});
const turnBudgetFailure = (sessionFile: string, cwd: string, ctx: ExecuteContext) => ({
  ...successfulAdapterResult(), exitCode: 1, errorCode: "turn_budget_exceeded", errorMessage: "turn budget exhausted",
  sessionId: sessionFile, sessionParams: { sessionId: sessionFile, cwd }, sessionDisplayId: sessionFile, ...configTarget(ctx),
});
const okResult = (ctx: ExecuteContext) => ({ ...successfulAdapterResult(), ...configTarget(ctx) });

async function waitForChildren(db: Db, parentRunId: string): Promise<RunRow[]> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const children = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
    if (children.length > 0) return children;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return [];
}

async function driveFallbackChain(db: Db, f: Awaited<ReturnType<typeof seed>>, extraContext: Record<string, unknown> = {}) {
  const session = await writeSessionFile();
  tempDirs.push(session.dir);
  let call = 0;
  executeSpy.mockImplementation(async (input: ExecuteContext) => {
    call += 1;
    if (call === 1) return lengthResult(input);
    if (call === 2) return turnBudgetFailure(session.file, adapterWorkspaceCwd(input), input);
    return okResult(input);
  });
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(f.agentId, "on_demand",
    { issueId: f.issueId, missionId: f.missionId, taskKey: `issue:${f.issueId}`, ...extraContext },
    "manual", { actorId: "test", actorType: "system" });
  if (!run) throw new Error("expected run");
  await waitForRunTerminal(heartbeat, run.id);
  const fallbackRun = (await waitForChildren(db, run.id))[0]!;
  const fallbackTerminal = await waitForRunTerminal(heartbeat, fallbackRun.id);
  expect(fallbackTerminal.errorCode).toBe("turn_budget_exceeded");
  const continuation = (await waitForChildren(db, fallbackRun.id))[0]!;
  const terminal = await waitForRunTerminal(heartbeat, continuation.id);
  return { run, fallbackRun, continuation, terminal };
}

describeEmbeddedPostgres("heartbeat turn-budget fallback continuation dispatch", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-tbf-continuation-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    executeSpy.mockReset();
    resetDevinLocalAvailabilityCacheForTests();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  it("1. cross-adapter fallback continuation keeps the fallback adapter and model", async () => {
    const chain = await driveFallbackChain(db, await seed(db, "devin"));
    expect(chain.fallbackRun.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback", fallbackOfRunId: chain.run.id, fallbackAdapterType: "pi_local", fallbackModel: FALLBACK_MODEL,
    });
    expect(chain.continuation.contextSnapshot).toMatchObject({
      wakeReason: "adapter_failed_retry",
      [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: chain.fallbackRun.id,
      [STAMP]: chain.fallbackRun.id,
    });
    expect(chain.terminal.status).toBe("succeeded");
    expect(executeSpy).toHaveBeenCalledTimes(3);
    const config = executeSpy.mock.calls[2]?.[0]?.config as Record<string, unknown> | undefined;
    expect(config).toMatchObject({ model: FALLBACK_MODEL, adapterType: "pi_local" });
    expect("command" in (config ?? {})).toBe(false);
  });

  it("2. lightweight-task fallback continuation is not rerouted to devin_local", async () => {
    const chain = await driveFallbackChain(db, await seed(db, "devin"), { execution: { tier: "lightweight" } });
    expect(chain.terminal.status).toBe("succeeded");
    expect(chain.continuation.contextSnapshot).not.toHaveProperty("paperclipAdapterRouting");
    expect(executeSpy).toHaveBeenCalledTimes(3);
    expect(executeSpy.mock.calls[2]?.[0]?.config).toMatchObject({ model: FALLBACK_MODEL, adapterType: "pi_local" });
  });

  it("3. recovery-origin fallback continuation keeps the fallback model", async () => {
    const chain = await driveFallbackChain(db, await seed(db, "pi", "mission_main_executor_unblock"));
    expect(chain.terminal.status).toBe("succeeded");
    expect(executeSpy).toHaveBeenCalledTimes(3);
    expect(executeSpy.mock.calls[2]?.[0]?.config).toMatchObject({ command: "pi", model: FALLBACK_MODEL });
  });

  it("4. primary-run continuation stays on the primary config with a null fallback stamp", async () => {
    const f = await seed(db, "devin");
    const session = await writeSessionFile();
    tempDirs.push(session.dir);
    let call = 0;
    executeSpy.mockImplementation(async (input: ExecuteContext) => {
      call += 1;
      return call === 1 ? turnBudgetFailure(session.file, adapterWorkspaceCwd(input), input) : okResult(input);
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(f.agentId, "on_demand",
      { issueId: f.issueId, missionId: f.missionId, taskKey: `issue:${f.issueId}` },
      "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    expect((await waitForRunTerminal(heartbeat, run.id)).errorCode).toBe("turn_budget_exceeded");
    const continuation = (await waitForChildren(db, run.id))[0]!;
    expect(continuation.contextSnapshot).toMatchObject({
      wakeReason: "adapter_failed_retry",
      [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: run.id,
      [STAMP]: null,
    });
    expect(await waitForRunTerminal(heartbeat, continuation.id)).toMatchObject({ status: "succeeded" });
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(executeSpy.mock.calls[1]?.[0]?.config).toMatchObject({ model: DEVIN_MODEL });
  });

  it("5. fallback -> process_lost retry -> continuation stays on the primary config", async () => {
    const f = await seed(db, "devin");
    const agentRow = await db.select().from(agents).where(eq(agents.id, f.agentId)).then((rows) => rows[0]!);
    const deps: HeartbeatRetryEnqueueDeps = { db, resolveSessionBeforeForWakeup: async () => null, appendRunEvent: async () => ({}) };
    const originRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: originRunId, companyId: f.companyId, agentId: f.agentId, issueId: f.issueId,
      invocationSource: "on_demand", triggerDetail: "system", status: "failed",
      contextSnapshot: { issueId: f.issueId, missionId: f.missionId },
    });
    const fallbackRun = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, invocationSource: "automation", triggerDetail: "system",
      status: "failed", processLossRetryCount: 0, retryOfRunId: originRunId,
      contextSnapshot: {
        issueId: f.issueId, missionId: f.missionId, wakeReason: "adapter_fallback", fallbackOfRunId: originRunId,
        fallbackReason: "run_failed", fallbackAttempt: 1, fallbackAdapterType: "pi_local", fallbackModel: FALLBACK_MODEL,
      },
    }).returning().then((rows) => rows[0]!);
    const retryRun = await enqueueProcessLossRetry(deps, fallbackRun, agentRow, new Date(), { kind: "process_lost" });
    expect(retryRun).not.toBeNull();
    const retryContext = parseObject(retryRun!.contextSnapshot);
    expect(retryContext).toMatchObject({ wakeReason: "process_lost_retry", fallbackOfRunId: originRunId, fallbackModel: FALLBACK_MODEL });
    expect(isValidAdapterFallbackRetryRun({ run: retryRun!, context: retryContext })).toBe(false);
    const continuation = await enqueueProcessLossRetry(deps, retryRun!, agentRow, new Date(), {
      kind: "turn_budget_continuation",
      checkpoint: makeTurnBudgetContinuationCheckpoint({
        adapterType: "devin_local", sessionId: "tbf-primary-session", sessionParams: { sessionId: "tbf-primary-session" }, cwd: "/tmp",
      }),
    });
    expect(continuation).not.toBeNull();
    const context = parseObject(continuation!.contextSnapshot);
    expect(context).toMatchObject({
      wakeReason: "adapter_failed_retry",
      [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: retryRun!.id,
      [STAMP]: null,
    });
    expect(isValidAdapterFallbackRetryRun({ run: continuation!, context })).toBe(false);
    expect(resolveAdapterFallbackAdapterType({ run: continuation!, context, defaultAdapterType: "devin_local" })).toBe("devin_local");
    expect(applyAdapterFallbackRuntimeConfig({
      run: continuation!, context, config: { command: "/usr/local/bin/devin", model: DEVIN_MODEL }, defaultAdapterType: "devin_local",
    })).toEqual({ command: "/usr/local/bin/devin", model: DEVIN_MODEL });
  });
});
