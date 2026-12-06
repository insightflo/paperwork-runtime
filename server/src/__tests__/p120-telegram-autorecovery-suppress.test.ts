import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agentRuntimeState, agentTaskSessions, agentWakeupRequests, agents, channelConfigs,
  companies, companySkills, costEvents, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issues,
} from "@paperwork/db";
import type { LiveEvent } from "@paperwork/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const { adapterMode, enqueueControl, telegramSender, outboundHandlers, activeProcs } = vi.hoisted(() => ({
  adapterMode: { handler: null as null | ((ctx: { runId: string; agent: { id: string } }) => Promise<Record<string, unknown>>) },
  enqueueControl: { throwOnFallback: false },
  telegramSender: vi.fn().mockResolvedValue(undefined),
  outboundHandlers: new Map<string, (event: LiveEvent) => Promise<void>>(),
  activeProcs: new Map<string, { child: ChildProcess; graceSec: number }>(),
}));

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: (ctx: { runId: string; agent: { id: string } }) => adapterMode.handler!(ctx),
  })),
  runningProcesses: activeProcs,
}));
vi.mock("../channel/index.js", () => ({
  getChannelRegistry: () => ({
    getTelegramSender: () => telegramSender,
    registerOutboundHandler: (companyId: string, fn: (event: LiveEvent) => Promise<void>) => outboundHandlers.set(companyId, fn),
  }),
}));
vi.mock("../services/run-honesty-guard.js", () => ({
  applyRunHonestyCaveat: vi.fn(async (_db, _run, text) => text),
}));
vi.mock("../services/heartbeat-retry-enqueue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-retry-enqueue.js")>();
  return {
    ...actual,
    enqueueAdapterFallbackRun: async (...args: Parameters<typeof actual.enqueueAdapterFallbackRun>) => {
      if (enqueueControl.throwOnFallback) {
        enqueueControl.throwOnFallback = false;
        throw new Error("simulated enqueueAdapterFallbackRun failure");
      }
      return actual.enqueueAdapterFallbackRun(...args);
    },
  };
});

import { initOutboundNotifier } from "../channel/telegram/outbound.js";
import { shouldSuppressRunFailure } from "../channel/telegram/run-failure-notification.js";
import { heartbeatService } from "../services/heartbeat.js";
import { reapOrphanedRuns, type HeartbeatOrphanReaperDeps } from "../services/heartbeat-orphan-reaper.js";
import { registerLiveEventTransport } from "../services/live-events.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbedded = support.supported ? describe : describe.skip;
const FALLBACK_CFG = {
  command: "pi",
  fallback: { maxAttempts: 1, order: [{ adapterType: "pi_local", command: "pi", provider: "openai", model: "gpt-4.1-mini" }] },
};

async function waitForSettled(db: ReturnType<typeof createDb>, runId: string, issueId: string, agentId: string, requireIssueReleased = true) {
  for (let i = 0; i < 100; i += 1) {
    const [run, issue, agent] = await Promise.all([
      db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((r) => r[0] ?? null),
      db.select().from(issues).where(eq(issues.id, issueId)).then((r) => r[0] ?? null),
      db.select().from(agents).where(eq(agents.id, agentId)).then((r) => r[0] ?? null),
    ]);
    const terminal = run && ["succeeded", "failed", "timed_out", "cancelled"].includes(run.status);
    if (terminal && agent && agent.status !== "running" && (!requireIssueReleased || (issue?.executionRunId === null && issue?.checkoutRunId === null))) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for run ${runId} / issue ${issueId} / agent ${agentId}`);
}

describeEmbedded("P1-20 Telegram false failure alert suppression for auto-recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let stopTransport: (() => void) | null = null;
  let pendingOutbound: Promise<void>[] = [];
  let pendingSettlement: { runId: string; issueId: string; agentId: string; release: boolean } | null = null;
  const children = new Set<ChildProcess>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p120-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    adapterMode.handler = null;
    enqueueControl.throwOnFallback = false;
    outboundHandlers.clear();
    activeProcs.clear();
    pendingOutbound = [];
  });

  afterEach(async () => {
    stopTransport?.();
    stopTransport = null;
    for (const c of children) { if (c.exitCode === null) c.kill("SIGKILL"); }
    children.clear();
    if (pendingSettlement) {
      await waitForSettled(db, pendingSettlement.runId, pendingSettlement.issueId, pendingSettlement.agentId, pendingSettlement.release).catch(() => undefined);
      pendingSettlement = null;
    }
    await Promise.all(pendingOutbound);
    for (const table of [
      costEvents, activityLog, agentTaskSessions, heartbeatRunEvents, heartbeatRuns,
      agentWakeupRequests, issueComments, issues, agentRuntimeState, channelConfigs, companySkills, agents, companies,
    ]) await db.delete(table);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  async function setupScenario(opts: { adapterConfig?: Record<string, unknown>; stale?: boolean } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const prefix = `P${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "P1-20 Co", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "coder", status: opts.stale ? "paused" : "active",
      adapterType: "pi_local", adapterConfig: opts.adapterConfig ?? FALLBACK_CFG, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, identifier: `${prefix}-1`, title: "P1-20 Issue",
      status: "in_progress", assigneeAgentId: agentId, originKind: "manual",
    });
    await db.insert(channelConfigs).values({ companyId, kind: "telegram", enabled: true, configJson: { telegramChatId: 42 } });
    await initOutboundNotifier(db);
    const statusEvents: LiveEvent[] = [];
    stopTransport = registerLiveEventTransport((event) => {
      if (event.companyId !== companyId) return;
      if (event.type === "heartbeat.run.status") statusEvents.push(event);
      const handler = outboundHandlers.get(companyId);
      if (handler) pendingOutbound.push(handler(event));
    });
    return { companyId, agentId, issueId, statusEvents };
  }

  async function invokeAndWait(agentId: string, issueId: string, release = true) {
    const run = await heartbeatService(db).invoke(agentId, "on_demand", { taskKey: `issue:${issueId}`, issueId }, "manual", { actorType: "system", actorId: "test" });
    pendingSettlement = { runId: run!.id, issueId, agentId, release };
    await waitForSettled(db, run!.id, issueId, agentId, release);
    pendingSettlement = null;
    await Promise.all(pendingOutbound);
    return run!;
  }

  it("suppresses Telegram alert when P0-59b adapter fallback is scheduled", async () => {
    const { agentId, issueId, statusEvents } = await setupScenario();
    let calls = 0;
    adapterMode.handler = async (ctx) => {
      calls += 1;
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      if (calls === 1) {
        await db.update(heartbeatRuns).set({ processLossRetryCount: 1 }).where(eq(heartbeatRuns.id, ctx.runId));
        return { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed", errorMessage: "Model failed", provider: "anthropic", model: "claude-opus-4-6" };
      }
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, resultJson: { summary: "ok" } };
    };
    const run = await invokeAndWait(agentId, issueId);
    const failed = statusEvents.filter((e) => e.payload.runId === run.id && e.payload.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({ willRetry: true, fallbackScheduled: true });
    expect(failed[0]!.payload.autoRetryScheduled).toBeUndefined();
    expect(shouldSuppressRunFailure(failed[0]!.payload)).toBe(true);
    expect(telegramSender).not.toHaveBeenCalled();
  });

  it("suppresses Telegram alert when P0-31 turn_budget_exceeded continuation is scheduled", async () => {
    const { agentId, issueId, statusEvents } = await setupScenario({ adapterConfig: { command: "pi" } });
    let calls = 0;
    adapterMode.handler = async (ctx) => {
      calls += 1;
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      if (calls === 1) {
        return {
          exitCode: 1, signal: null, timedOut: false, errorCode: "turn_budget_exceeded",
          errorMessage: "Turn budget exhausted", sessionId: import.meta.filename, sessionParams: { sessionId: import.meta.filename, cwd: "/tmp" },
        };
      }
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, resultJson: { summary: "done" } };
    };
    const run = await invokeAndWait(agentId, issueId);
    const failed = statusEvents.filter((e) => e.payload.runId === run.id && e.payload.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({ willRetry: true, autoRetryScheduled: true });
    expect(failed[0]!.payload.fallbackScheduled).toBeUndefined();
    expect(shouldSuppressRunFailure(failed[0]!.payload)).toBe(true);
    expect(telegramSender).not.toHaveBeenCalled();
  });

  it("sends Telegram alert once when failure is unrecovered (no retry or fallback scheduled)", async () => {
    const { agentId, issueId, statusEvents } = await setupScenario({ adapterConfig: { command: "pi" } });
    adapterMode.handler = async (ctx) => {
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      await db.update(heartbeatRuns).set({ processLossRetryCount: 1 }).where(eq(heartbeatRuns.id, ctx.runId));
      return { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed", errorMessage: "401 Unauthorized: invalid key" };
    };
    const run = await invokeAndWait(agentId, issueId);
    const failed = statusEvents.filter((e) => e.payload.runId === run.id && e.payload.status === "failed");
    expect(failed).toHaveLength(1);
    expect("willRetry" in failed[0]!.payload).toBe(false);
    expect("autoRetryScheduled" in failed[0]!.payload).toBe(false);
    expect("fallbackScheduled" in failed[0]!.payload).toBe(false);
    expect(shouldSuppressRunFailure(failed[0]!.payload)).toBe(false);
    expect(telegramSender).toHaveBeenCalledExactlyOnceWith(42, expect.stringContaining("런 실패"));
  });

  it("still emits heartbeat.run.status once via finally and alerts when recovery enqueue throws", async () => {
    const { agentId, issueId, statusEvents } = await setupScenario();
    enqueueControl.throwOnFallback = true;
    adapterMode.handler = async (ctx) => {
      await db.update(issues).set({ checkoutRunId: ctx.runId, executionRunId: ctx.runId }).where(eq(issues.id, issueId));
      await db.update(heartbeatRuns).set({ processLossRetryCount: 1 }).where(eq(heartbeatRuns.id, ctx.runId));
      return { exitCode: 1, signal: null, timedOut: false, errorCode: "adapter_failed", errorMessage: "Model failed before enqueue throw" };
    };
    const run = await invokeAndWait(agentId, issueId, false);
    const failed = statusEvents.filter((e) => e.payload.runId === run.id && e.payload.status === "failed");
    expect(failed).toHaveLength(1);
    expect("willRetry" in failed[0]!.payload).toBe(false);
    expect("fallbackScheduled" in failed[0]!.payload).toBe(false);
    expect(shouldSuppressRunFailure(failed[0]!.payload)).toBe(false);
    expect(telegramSender).toHaveBeenCalledExactlyOnceWith(42, expect.stringContaining("런 실패"));
  });

  it("suppresses stale-timeout fallback alert and never duplicates on fenced orphan-reaper process_lost", async () => {
    const { companyId, agentId, issueId, statusEvents } = await setupScenario({ stale: true });
    const runId = randomUUID(), wakeId = randomUUID(), staleAt = new Date(Date.now() - 901_000);
    await db.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId, source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId }, status: "claimed", runId, claimedAt: staleAt, createdAt: staleAt, updatedAt: staleAt,
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "assignment", triggerDetail: "system", status: "running",
      wakeupRequestId: wakeId, contextSnapshot: { issueId }, startedAt: staleAt, createdAt: staleAt, updatedAt: staleAt,
    });
    await db.update(issues).set({ checkoutRunId: runId, executionRunId: runId }).where(eq(issues.id, issueId));
    const child = spawn("sleep", ["60"]);
    children.add(child);
    activeProcs.set(runId, { child, graceSec: 1 });

    await heartbeatService(db).reapOrphanedRuns({ activeExecutionTimeoutMs: 900_000, queuedStaleThresholdMs: 0 });
    await Promise.all(pendingOutbound);

    const timedOut = statusEvents.filter((e) => e.payload.runId === runId && e.payload.status === "timed_out");
    expect(timedOut).toHaveLength(1);
    expect(timedOut[0]!.payload).toMatchObject({ willRetry: true, fallbackScheduled: true });
    expect(shouldSuppressRunFailure(timedOut[0]!.payload)).toBe(true);
    expect(telegramSender).not.toHaveBeenCalled();

    const publishSpy = vi.fn();
    const orphanRun = { id: randomUUID(), companyId, agentId, status: "running", wakeupRequestId: null, processPid: 999999, processLossRetryCount: 0, contextSnapshot: {} };
    const fakeChain = { innerJoin: () => fakeChain, where: () => fakeChain, orderBy: () => fakeChain, limit: () => fakeChain, then: (r: (v: unknown) => unknown) => Promise.resolve([]).then(r) };
    let selectCall = 0;
    const fakeDb = { select: () => ({ from: () => (selectCall++ === 0 ? { innerJoin: () => ({ where: async () => [{ run: orphanRun, adapterType: "pi_local" }] }) } : fakeChain) }) };
    await reapOrphanedRuns({
      db: fakeDb, appendRunEvent: vi.fn(), nextRunEventSeq: vi.fn(async () => 1),
      setRunStatus: vi.fn(async () => null), setWakeupStatus: vi.fn(), recordQueueTransitionEvent: vi.fn(),
      finalizeAgentStatus: vi.fn(), countRunningRunsForAgent: vi.fn(async () => 0),
      getAgent: vi.fn(async () => null), getRun: vi.fn(async () => ({ ...orphanRun, status: "failed" })),
      demoteAgentStuckDetached: vi.fn(), startNextQueuedRunForAgent: vi.fn(), releaseIssueExecutionAndPromote: vi.fn(),
      resolveRunActiveExecutionTimeoutMs: vi.fn(async (_r: unknown, b: number) => b),
      runTerminalReleaseContinuation: vi.fn(async () => ({ kind: "complete" })), retryEnqueueDeps: {},
      wikiSvc: { recordFailure: vi.fn(async () => ({})) }, activeRunExecutions: new Set(), terminalContinuationInflight: new Set(),
      getTerminalContinuationScanCursor: () => null, setTerminalContinuationScanCursor: () => {},
      publishHeartbeatRunStatus: publishSpy, setHeartbeatRunStatus: vi.fn(async () => null),
      enqueueProcessLossRetry: vi.fn(async () => null), enqueueAdapterFallbackRun: vi.fn(async () => null),
      settleHeartbeatAfterExecution: vi.fn(), readTerminalReleaseManifest: vi.fn(async () => ({ kind: "missing" })), TERMINAL_RELEASE_EVENT_TYPE: "x",
    } as unknown as HeartbeatOrphanReaperDeps);
    expect(publishSpy).not.toHaveBeenCalled();
  });
});
