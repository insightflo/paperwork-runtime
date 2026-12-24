import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agentWakeupRequests, agents, companies, heartbeatRuns, heartbeatRunEvents, issues, missions } from "@paperwork/db";
import { TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY } from "@paperwork/adapter-utils";
import { EXECUTION_TARGET_CONTEXT_KEY } from "../services/heartbeat-failure-fallback.js";
import {
  TURN_BUDGET_CONTINUATION_ADMISSION_KEY,
  TURN_BUDGET_CONTINUATION_COUNT_KEY,
  TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY,
} from "../services/heartbeat-retry-context.js";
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
type NonExecCode = "turn_budget_exceeded" | "per_call_time_fuse_exceeded" | "adapter_failed";

// [flaky-tests-1224 항목4] 랜덤 hex 3자 prefix는 짧아서 같은 파일 내 두 seed가
//   companies_issue_prefix_idx 유일 제약에 충돌할 수 있다(붕괴 확률 ~파일당 2%).
//   회사별 1씩 증가하는 카운터를 앞세워 항상 유일하게 만든다(text 컬럼 — 길이·문자 규칙 위반 없음).
let seedCounter = 0;

const DEFAULT_ADAPTER_CONFIG = {
  command: "pi",
  provider: "openai",
  model: "model-primary",
  fallback: {
    automatic: true,
    maxAttempts: 2,
    order: [
      { command: "pi", provider: "anthropic", model: "model-fallback-1" },
      { command: "pi", provider: "google", model: "model-fallback-2" },
    ],
  },
};

async function seed(db: Db, adapterConfig: Record<string, unknown> = DEFAULT_ADAPTER_CONFIG) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const prefix = `P59B${String(++seedCounter)}${companyId.replace(/-/g, "").slice(0, 3).toUpperCase()}`;
  await db.insert(companies).values({ id: companyId, name: "P059b Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "P059b Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig, runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P059b mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "P059b issue", status: "todo", assigneeAgentId: agentId, identifier: `${prefix}-1`,
  });
  return { companyId, agentId, missionId, issueId };
}

function failResult(errorCode: NonExecCode, model = "model-primary", provider = "openai", sessionFile?: string, cwd = "/tmp") {
  return {
    ...successfulAdapterResult(),
    exitCode: 1,
    errorCode,
    errorMessage: `${errorCode} failure`,
    provider,
    model,
    ...(sessionFile ? { sessionId: sessionFile, sessionParams: { sessionId: sessionFile, cwd }, sessionDisplayId: sessionFile } : {}),
  };
}

function okResult(model: string, provider = "anthropic") {
  return { ...successfulAdapterResult(), exitCode: 0, errorCode: null, errorMessage: null, provider, model };
}

async function writeSessionFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-p059b-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, JSON.stringify({ type: "session", id: "s1" }), "utf8");
  return { dir, file };
}

async function invokeAndSettle(db: Db, f: { agentId: string; missionId: string; issueId: string }) {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(f.agentId, "on_demand", {
    issueId: f.issueId, missionId: f.missionId, taskKey: `issue:${f.issueId}`,
  }, "manual", { actorId: "test", actorType: "system" });
  if (!run) throw new Error("expected run");
  const terminal = await waitForRunTerminal(heartbeat, run.id);
  await new Promise((r) => setTimeout(r, 150));
  return { heartbeat, run, terminal };
}

const successorsOf = (db: Db, runId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, runId));
const eventsOf = (db: Db, runId: string) => db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
const wakesOf = (db: Db, agentId: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));

async function waitForChildRun(db: Db, parentRunId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const children = await successorsOf(db, parentRunId);
    if (children.length > 0) return children;
    await new Promise((r) => setTimeout(r, 25));
  }
  return [];
}

// [flaky-tests-1224 항목2] 후계 이벤트도 부모 런 종결 이후에야 폴백 처리가 기록한다 —
//   고정 settle 직후 즉시 검사 대신 유한 폴(5s)로 기다린다(부재 검사는 기존 settle 유지).
async function waitForRunEvent(
  db: Db,
  runId: string,
  matches: (event: typeof heartbeatRunEvents.$inferSelect) => boolean,
) {
  const deadline = Date.now() + 5_000;
  let events = await eventsOf(db, runId);
  while (!events.some(matches) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    events = await eventsOf(db, runId);
  }
  return events;
}

const CODES: readonly NonExecCode[] = ["turn_budget_exceeded", "per_call_time_fuse_exceeded", "adapter_failed"];
const MATRIX = CODES.flatMap((first) => CODES.map((second) => [first, second] as const));

describeEmbeddedPostgres("P0-59b universal 3x3 consecutive-2 non-executable fallback promotion", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p059b-matrix-"); db = createDb(tempDb.connectionString); }, 60_000);
  afterEach(async () => { executeSpy.mockReset(); globalUsageLimitGate.clear(); await new Promise((r) => setTimeout(r, 100)); });
  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  it.each(MATRIX)("promotes %s -> %s directly to fallback #1 with accurate fallbackReason", async (firstCode, secondCode) => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => failResult(firstCode))
      .mockImplementationOnce(async () => failResult(secondCode))
      .mockImplementationOnce(async (ctx: { config: Record<string, unknown> }) => okResult(String(ctx.config.model), String(ctx.config.provider)));

    const first = await invokeAndSettle(db, f);
    let secondRunId: string;
    let heartbeat = first.heartbeat;

    if (firstCode === "adapter_failed") {
      // Single adapter_failed queues adapter_failed_transient automatically; that child fails with secondCode -> streak=2 -> fallback #1
      const transientChildren = await waitForChildRun(db, first.run.id);
      expect(transientChildren).toHaveLength(1);
      const secondTerminal = await waitForRunTerminal(heartbeat, transientChildren[0]!.id);
      expect(secondTerminal.errorCode).toBe(secondCode);
      secondRunId = secondTerminal.id;
    } else {
      expect(await successorsOf(db, first.run.id)).toHaveLength(0);
      const second = await invokeAndSettle(db, f);
      heartbeat = second.heartbeat;
      secondRunId = second.run.id;
    }

    const fallbackChildren = await waitForChildRun(db, secondRunId);
    expect(fallbackChildren).toHaveLength(1);
    const fallbackTerminal = await waitForRunTerminal(heartbeat, fallbackChildren[0]!.id);
    const expectedReason = firstCode === "per_call_time_fuse_exceeded" && secondCode === "per_call_time_fuse_exceeded"
      ? "per_call_time_fuse_exceeded"
      : "consecutive_non_executable_failure";

    expect(fallbackTerminal.status).toBe("succeeded");
    expect(fallbackTerminal.contextSnapshot).toMatchObject({
      wakeReason: "adapter_fallback",
      fallbackOfRunId: secondRunId,
      fallbackReason: expectedReason,
      fallbackProvider: "anthropic",
      fallbackModel: "model-fallback-1",
      [EXECUTION_TARGET_CONTEXT_KEY]: { adapterType: "pi_local", provider: "anthropic", model: "model-fallback-1" },
    });
    const secondEvents = await waitForRunEvent(db, secondRunId, (e) => {
      const p = e.payload as Record<string, unknown> | null;
      return p?.consecutiveFailureCount === 2 && Array.isArray(p.consecutiveErrorCodes)
        && p.consecutiveErrorCodes[0] === secondCode && p.consecutiveErrorCodes[1] === firstCode;
    });
    expect(secondEvents.some((e) => {
      const p = e.payload as Record<string, unknown> | null;
      return p?.consecutiveFailureCount === 2 && Array.isArray(p.consecutiveErrorCodes)
        && p.consecutiveErrorCodes[0] === secondCode && p.consecutiveErrorCodes[1] === firstCode;
    })).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it("strips all 4 turnBudgetContinuation* keys when turn_budget_continuation fails and promotes to cross-adapter fallback #1", async () => {
    const session = await writeSessionFile();
    tempDirs.push(session.dir);
    const f = await seed(db, {
      ...DEFAULT_ADAPTER_CONFIG,
      fallback: {
        automatic: true,
        maxAttempts: 2,
        order: [{ adapterType: "codex_local", command: "codex", provider: "anthropic", model: "model-fallback-1" }],
      },
    });
    executeSpy
      .mockImplementationOnce(async () => failResult("turn_budget_exceeded", "model-primary", "openai", session.file, session.dir))
      .mockImplementationOnce(async () => failResult("per_call_time_fuse_exceeded", "model-primary", "openai"))
      .mockImplementationOnce(async () => okResult("model-fallback-1", "anthropic"));

    const run1 = await invokeAndSettle(db, f);
    const contChildren = await waitForChildRun(db, run1.run.id);
    expect(contChildren).toHaveLength(1);
    const run2 = await waitForRunTerminal(run1.heartbeat, contChildren[0]!.id);
    expect(run2.errorCode).toBe("per_call_time_fuse_exceeded");
    expect((run2.contextSnapshot as Record<string, unknown>)[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBe(run1.run.id);

    const fbChildren = await waitForChildRun(db, run2.id);
    expect(fbChildren).toHaveLength(1);
    const run3 = await waitForRunTerminal(run1.heartbeat, fbChildren[0]!.id);
    expect(run3.status).toBe("succeeded");
    expect(run3.errorCode).toBeNull();
    const ctx3 = run3.contextSnapshot as Record<string, unknown>;
    expect(ctx3[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
    expect(ctx3[TURN_BUDGET_CONTINUATION_CHECKPOINT_KEY]).toBeUndefined();
    expect(ctx3[TURN_BUDGET_CONTINUATION_COUNT_KEY]).toBeUndefined();
    expect(ctx3[TURN_BUDGET_CONTINUATION_ADMISSION_KEY]).toBeUndefined();
    expect(ctx3).toMatchObject({ fallbackReason: "consecutive_non_executable_failure", fallbackAdapterType: "codex_local" });
    expect(executeSpy).toHaveBeenCalledTimes(3);
  });

  it("skips turn_budget_resume on per_call_time_fuse_exceeded -> turn_budget_exceeded (with checkpoint) and promotes directly to fallback #1", async () => {
    const session = await writeSessionFile();
    tempDirs.push(session.dir);
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => failResult("per_call_time_fuse_exceeded"))
      .mockImplementationOnce(async () => failResult("turn_budget_exceeded", "model-primary", "openai", session.file, session.dir))
      .mockImplementationOnce(async () => okResult("model-fallback-1"));

    await invokeAndSettle(db, f);
    const second = await invokeAndSettle(db, f);
    const children = await waitForChildRun(db, second.run.id);
    expect(children).toHaveLength(1);
    const fbTerminal = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(fbTerminal.status).toBe("succeeded");
    expect(fbTerminal.contextSnapshot).toMatchObject({ wakeReason: "adapter_fallback", fallbackReason: "consecutive_non_executable_failure" });
    const wakes = await wakesOf(db, f.agentId);
    expect(wakes.filter((w) => w.reason === "adapter_failed_retry")).toHaveLength(0);
    expect((fbTerminal.contextSnapshot as Record<string, unknown>)[TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]).toBeUndefined();
  });

  it("skips adapter_failed_transient on turn_budget_exceeded -> adapter_failed (short duration) and promotes directly to fallback #1", async () => {
    const f = await seed(db);
    executeSpy
      .mockImplementationOnce(async () => failResult("turn_budget_exceeded"))
      .mockImplementationOnce(async () => failResult("adapter_failed"))
      .mockImplementationOnce(async () => okResult("model-fallback-1"));

    await invokeAndSettle(db, f);
    const second = await invokeAndSettle(db, f);
    const children = await waitForChildRun(db, second.run.id);
    expect(children).toHaveLength(1);
    const fbTerminal = await waitForRunTerminal(second.heartbeat, children[0]!.id);
    expect(fbTerminal.status).toBe("succeeded");
    expect(fbTerminal.contextSnapshot).toMatchObject({ wakeReason: "adapter_fallback", fallbackReason: "consecutive_non_executable_failure" });
    const wakes = await wakesOf(db, f.agentId);
    expect(wakes.filter((w) => w.reason === "adapter_failed_retry")).toHaveLength(0);
  });

  it("preserves single-hit turn_budget_resume and adapter_failed_transient when fallback automatic is false", async () => {
    const session = await writeSessionFile();
    tempDirs.push(session.dir);
    const autoOff = { ...DEFAULT_ADAPTER_CONFIG, fallback: { ...DEFAULT_ADAPTER_CONFIG.fallback, automatic: false } };

    const f1 = await seed(db, autoOff);
    executeSpy
      .mockImplementationOnce(async () => failResult("per_call_time_fuse_exceeded"))
      .mockImplementationOnce(async () => failResult("turn_budget_exceeded", "model-primary", "openai", session.file, session.dir))
      .mockImplementationOnce(async () => okResult("model-primary", "openai"));
    await invokeAndSettle(db, f1);
    const run1b = await invokeAndSettle(db, f1);
    const cont = await waitForChildRun(db, run1b.run.id);
    expect(cont).toHaveLength(1);
    const contTerminal = await waitForRunTerminal(run1b.heartbeat, cont[0]!.id);
    expect(contTerminal.status).toBe("succeeded");
    expect(contTerminal.contextSnapshot).toMatchObject({
      wakeReason: "adapter_failed_retry", retryReason: "turn_budget_exceeded", [TURN_BUDGET_CONTINUATION_OF_RUN_ID_KEY]: run1b.run.id,
    });
    expect((await wakesOf(db, f1.agentId)).some((w) => w.reason === "adapter_failed_retry")).toBe(true);

    const f2 = await seed(db, autoOff);
    executeSpy
      .mockImplementationOnce(async () => failResult("turn_budget_exceeded"))
      .mockImplementationOnce(async () => failResult("adapter_failed"))
      .mockImplementationOnce(async () => okResult("model-primary", "openai"));
    await invokeAndSettle(db, f2);
    const run2b = await invokeAndSettle(db, f2);
    const retry = await waitForChildRun(db, run2b.run.id);
    expect(retry).toHaveLength(1);
    const retryTerminal = await waitForRunTerminal(run2b.heartbeat, retry[0]!.id);
    expect(retryTerminal.status).toBe("succeeded");
    expect(retryTerminal.contextSnapshot).toMatchObject({ wakeReason: "adapter_failed_retry", retryReason: "adapter_failed" });
    expect((await wakesOf(db, f2.agentId)).some((w) => w.reason === "adapter_failed_retry")).toBe(true);
  });
});
