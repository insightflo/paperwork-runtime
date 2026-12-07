import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb, agentWakeupRequests, agents, companies, heartbeatRuns, issues, missions,
} from "@paperwork/db";
import { EXECUTION_TARGET_CONTEXT_KEY } from "../services/heartbeat-failure-fallback.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type ExecuteContext = { config: Record<string, unknown> };

const PRIMARY_PROVIDER = "openai";
const PRIMARY_MODEL = "model-primary";
const FALLBACK_PROVIDER = "zhipu";
const FALLBACK_MODEL = "glm-5.3-flash";
const FALLBACK2_PROVIDER = "google";
const FALLBACK2_MODEL = "model-fallback-2";

function adapterConfig(automatic = true): Record<string, unknown> {
  return {
    command: "pi", provider: PRIMARY_PROVIDER, model: PRIMARY_MODEL,
    fallback: {
      automatic,
      maxAttempts: 2,
      order: [
        { command: "pi", provider: FALLBACK_PROVIDER, model: FALLBACK_MODEL },
        { command: "pi", provider: FALLBACK2_PROVIDER, model: FALLBACK2_MODEL },
      ],
    },
  };
}

async function seed(db: Db, automatic = true) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const prefix = `P128${companyId.replace(/-/g, "").slice(0, 3).toUpperCase()}`;
  await db.insert(companies).values({ id: companyId, name: "P128 Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P128 Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig: adapterConfig(automatic), runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P128 mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "P128 issue", status: "todo", assigneeAgentId: agentId, identifier: `${prefix}-1`,
  });
  return { companyId, agentId, missionId, issueId };
}

function failResult(errorCode: string, model = PRIMARY_MODEL, provider = PRIMARY_PROVIDER) {
  return { ...successfulAdapterResult(), exitCode: 1, errorCode, errorMessage: `${errorCode} failure`, provider, model };
}

function lengthResult(model = PRIMARY_MODEL, provider = PRIMARY_PROVIDER) {
  return failResult("output_length_exceeded", model, provider);
}

function okResult(ctx: ExecuteContext) {
  return {
    ...successfulAdapterResult(), exitCode: 0, errorCode: null, errorMessage: null,
    provider: String(ctx.config.provider), model: String(ctx.config.model),
  };
}

async function invokeAndSettle(db: Db, f: { agentId: string; missionId: string; issueId: string }) {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(f.agentId, "on_demand", {
    issueId: f.issueId, missionId: f.missionId, taskKey: `issue:${f.issueId}`,
  }, "manual", { actorId: "test", actorType: "system" });
  if (!run) throw new Error("expected run");
  const terminal = await waitForRunTerminal(heartbeat, run.id);
  await new Promise((resolve) => setTimeout(resolve, 150));
  return { heartbeat, run, terminal };
}

const successorsOf = (db: Db, runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
const wakesOf = (db: Db, agentId: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));

async function waitForChildren(db: Db, parentRunId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const children = await successorsOf(db, parentRunId);
    if (children.length > 0) return children;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return [];
}

async function enableAutomaticFallback(db: Db, agentId: string) {
  await db.update(agents).set({ adapterConfig: adapterConfig(true) }).where(eq(agents.id, agentId));
}

async function expectFallbackWake(db: Db, run: { id: string; wakeupRequestId: string | null }) {
  expect(run.wakeupRequestId).toBeTruthy();
  const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, run.wakeupRequestId!));
  expect(wake).toMatchObject({ reason: "adapter_fallback", runId: run.id });
}

describeEmbeddedPostgres("P1-28 output_length_exceeded adapter fallback", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p128-output-length-"); db = createDb(tempDb.connectionString); }, 60_000);
  afterEach(async () => { executeSpy.mockReset(); globalUsageLimitGate.clear(); await new Promise((r) => setTimeout(r, 100)); });
  afterAll(async () => { await tempDb?.cleanup(); });

  it("1. enqueues and executes fallback #1 on a single output_length_exceeded hit", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => lengthResult())
      .mockImplementationOnce(async (ctx: ExecuteContext) => okResult(ctx));
    const first = await invokeAndSettle(db, f);
    expect(first.terminal.errorCode).toBe("output_length_exceeded");

    const children = await waitForChildren(db, first.run.id);
    expect(children).toHaveLength(1);
    const child = await waitForRunTerminal(first.heartbeat, children[0]!.id);
    expect(child.status).toBe("succeeded");
    expect(child.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback", fallbackOfRunId: first.run.id, fallbackReason: "run_failed",
      fallbackAttempt: 1, fallbackCandidateIndex: 0, fallbackProvider: FALLBACK_PROVIDER, fallbackModel: FALLBACK_MODEL,
      [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: FALLBACK_PROVIDER, model: FALLBACK_MODEL },
    });
    await expectFallbackWake(db, child);
    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(executeSpy.mock.calls[1]?.[0]?.config).toMatchObject({ provider: FALLBACK_PROVIDER, model: FALLBACK_MODEL });
  });

  it("2. skips same-model transient retry for output_length_exceeded -> adapter_failed and promotes fallback #1", async () => {
    const f = await seed(db, false);
    executeSpy.mockImplementationOnce(async () => lengthResult());
    const first = await invokeAndSettle(db, f);
    expect(await successorsOf(db, first.run.id)).toHaveLength(0);

    await enableAutomaticFallback(db, f.agentId);
    executeSpy
      .mockImplementationOnce(async () => failResult("adapter_failed"))
      .mockImplementationOnce(async (ctx: ExecuteContext) => okResult(ctx));
    const second = await invokeAndSettle(db, f);
    const children = await waitForChildren(db, second.run.id);
    expect(children).toHaveLength(1);
    const child = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(child.status).toBe("succeeded");
    expect(child.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback", fallbackReason: "consecutive_non_executable_failure",
      fallbackProvider: FALLBACK_PROVIDER, fallbackModel: FALLBACK_MODEL,
    });
    expect((await wakesOf(db, f.agentId)).filter((wake) => wake.reason === "adapter_failed_retry")).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it("3. progresses fallback #1 output_length_exceeded to fallback #2", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => lengthResult())
      .mockImplementationOnce(async (ctx: ExecuteContext) => lengthResult(String(ctx.config.model), String(ctx.config.provider)))
      .mockImplementationOnce(async (ctx: ExecuteContext) => okResult(ctx));
    const primary = await invokeAndSettle(db, f);
    const firstChildren = await waitForChildren(db, primary.run.id);
    expect(firstChildren).toHaveLength(1);
    const fallback1 = await waitForRunTerminal(primary.heartbeat, firstChildren[0]!.id);
    expect(fallback1.errorCode).toBe("output_length_exceeded");
    expect(fallback1.contextSnapshot).toMatchObject({ fallbackModel: FALLBACK_MODEL, fallbackAttempt: 1 });

    const secondChildren = await waitForChildren(db, fallback1.id);
    expect(secondChildren).toHaveLength(1);
    const fallback2 = await waitForRunTerminal(primary.heartbeat, secondChildren[0]!.id);
    expect(fallback2.status).toBe("succeeded");
    expect(fallback2.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback", fallbackReason: "run_failed", fallbackAttempt: 2,
      fallbackCandidateIndex: 1, fallbackProvider: FALLBACK2_PROVIDER, fallbackModel: FALLBACK2_MODEL,
    });
    expect(executeSpy.mock.calls.map((call) => [call[0]?.config?.provider, call[0]?.config?.model])).toEqual([
      [PRIMARY_PROVIDER, PRIMARY_MODEL],
      [FALLBACK_PROVIDER, FALLBACK_MODEL],
      [FALLBACK2_PROVIDER, FALLBACK2_MODEL],
    ]);
  });

  it("4. promotes second consecutive primary output_length_exceeded when the first hit was fallback-disabled", async () => {
    const f = await seed(db, false);
    executeSpy.mockImplementationOnce(async () => lengthResult());
    const first = await invokeAndSettle(db, f);
    expect(await successorsOf(db, first.run.id)).toHaveLength(0);

    await enableAutomaticFallback(db, f.agentId);
    executeSpy
      .mockImplementationOnce(async () => lengthResult())
      .mockImplementationOnce(async (ctx: ExecuteContext) => okResult(ctx));
    const second = await invokeAndSettle(db, f);
    const children = await waitForChildren(db, second.run.id);
    expect(children).toHaveLength(1);
    const child = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(child.status).toBe("succeeded");
    expect(child.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback", fallbackReason: "consecutive_non_executable_failure",
      fallbackAttempt: 1, fallbackCandidateIndex: 0, fallbackProvider: FALLBACK_PROVIDER, fallbackModel: FALLBACK_MODEL,
    });
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });
});
