import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agents, agentTaskSessions, companies, heartbeatRuns, issues, missions } from "@paperwork/db";
import { ADAPTER_SESSION_MANAGEMENT, resolveSessionCompactionPolicy } from "@paperwork/adapter-utils";
import { evaluateSessionCompaction, evaluateTurnBudgetContinuationRotation } from "../services/heartbeat-retry-context.js";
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
type RunRow = typeof heartbeatRuns.$inferSelect;

async function writeSessionFile(messageCount: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-p123-"));
  const file = path.join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({ type: "session", id: "s1" }),
    ...Array.from({ length: messageCount }, (_, i) => JSON.stringify({ type: "message", id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant" })),
  ];
  await fs.writeFile(file, lines.join("\n"), "utf8");
  return { dir, file };
}

async function seedPiAgent(db: Db, runtimeConfig: Record<string, unknown> = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P1-23", issuePrefix: `P123${companyId.slice(0, 3)}`, requireBoardApprovalForNewAgents: false });
  const [agent] = await db.insert(agents).values({
    id: agentId, companyId, name: "Pi Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig: {}, permissions: {}, runtimeConfig,
  }).returning();
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P1-23 mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "P1-23 issue", status: "todo",
    assigneeAgentId: agentId, identifier: `P123-${companyId.slice(0, 3)}`,
  });
  return { companyId, agentId, missionId, issueId, agent: agent! };
}

function adapterWorkspaceCwd(input: unknown) {
  const context = (input as { context?: Record<string, unknown> }).context ?? {};
  const ws = typeof context.paperclipWorkspace === "object" && context.paperclipWorkspace !== null ? context.paperclipWorkspace as Record<string, unknown> : {};
  return typeof ws.cwd === "string" && ws.cwd.length > 0 ? ws.cwd : "/tmp";
}

function turnBudgetFailure(sessionFile: string, cwd: string) {
  return {
    ...successfulAdapterResult(), exitCode: 1, errorMessage: "turn budget exhausted", errorCode: "turn_budget_exceeded",
    sessionId: sessionFile, sessionParams: { sessionId: sessionFile, cwd }, sessionDisplayId: sessionFile,
  };
}

async function waitForChildRuns(db: Db, parentRunId: string): Promise<RunRow[]> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
    if (retries.length > 0) return retries;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return [];
}

describe("P1-23 policy defaults", () => {
  it("sets pi_local maxSessionMessages=180 while preserving DEFAULT=60 and maxRawInputTokens=300_000", () => {
    const piDefault = ADAPTER_SESSION_MANAGEMENT.pi_local?.defaultSessionCompaction;
    const cursorDefault = ADAPTER_SESSION_MANAGEMENT.cursor?.defaultSessionCompaction;
    expect(piDefault?.maxSessionMessages).toBe(180);
    expect(piDefault?.maxRawInputTokens).toBe(300_000);
    expect(cursorDefault?.maxSessionMessages).toBe(60);
    expect(resolveSessionCompactionPolicy("opencode_local", {}).policy.maxSessionMessages).toBe(60);
  });
});

describeEmbeddedPostgres("P1-23 session compaction & P0-31 continuation contract", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p123-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    executeSpy.mockReset();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  it.each([135, 220])("preserves P0-31 continuation session with %i messages under default pi_local policy (2x grace)", async (messageCount) => {
    const fixture = await seedPiAgent(db);
    const session = await writeSessionFile(messageCount);
    tempDirs.push(session.dir);
    const sessionsSeen: Array<string | null> = [];
    const contextsSeen: Array<Record<string, unknown>> = [];
    executeSpy.mockImplementation(async (input: { runtime: { sessionId: string | null }; context?: Record<string, unknown> }) => {
      sessionsSeen.push(input.runtime.sessionId);
      contextsSeen.push({ ...(input.context ?? {}) });
      const cwd = adapterWorkspaceCwd(input);
      if (sessionsSeen.length === 1) return turnBudgetFailure(session.file, cwd);
      return { ...successfulAdapterResult(), sessionId: session.file, sessionParams: { sessionId: session.file, cwd }, sessionDisplayId: session.file };
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    expect(run).toBeTruthy();
    const terminal = await waitForRunTerminal(heartbeat, run!.id);
    expect(terminal.errorCode).toBe("turn_budget_exceeded");
    const retries = await waitForChildRuns(db, run!.id);
    expect(retries).toHaveLength(1);
    const retryTerminal = await waitForRunTerminal(heartbeat, retries[0]!.id);
    expect(retryTerminal.status).toBe("succeeded");
    expect(sessionsSeen).toEqual([null, session.file]);
    expect(contextsSeen[1]?.paperclipSessionHandoff).toBeUndefined();
    expect(contextsSeen[1]?.paperclipSessionRotationReason).toBeUndefined();
  });

  it("rotates P0-31 continuation at 361 messages (exceeding bounded 2x grace = 360) and preserves 360", async () => {
    const fixture = await seedPiAgent(db);
    const atBoundary = await writeSessionFile(360);
    const overBoundary = await writeSessionFile(361);
    tempDirs.push(atBoundary.dir, overBoundary.dir);
    await db.insert(heartbeatRuns).values([
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "failed", sessionIdAfter: atBoundary.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId } },
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "failed", sessionIdAfter: overBoundary.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId } },
    ]);

    const boundaryDecision = await evaluateSessionCompaction(db, {
      agent: fixture.agent, sessionId: atBoundary.file, issueId: fixture.issueId, missionId: fixture.missionId, isTurnBudgetContinuation: true,
    });
    expect(boundaryDecision.rotate).toBe(false);

    const sessionsSeen: Array<string | null> = [];
    const contextsSeen: Array<Record<string, unknown>> = [];
    const fresh = await writeSessionFile(0);
    tempDirs.push(fresh.dir);
    executeSpy.mockImplementation(async (input: { runtime: { sessionId: string | null }; context?: Record<string, unknown> }) => {
      sessionsSeen.push(input.runtime.sessionId);
      contextsSeen.push({ ...(input.context ?? {}) });
      const cwd = adapterWorkspaceCwd(input);
      if (sessionsSeen.length === 1) return turnBudgetFailure(overBoundary.file, cwd);
      return { ...successfulAdapterResult(), sessionId: fresh.file, sessionParams: { sessionId: fresh.file, cwd }, sessionDisplayId: fresh.file };
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    await waitForRunTerminal(heartbeat, run!.id);
    const retries = await waitForChildRuns(db, run!.id);
    expect(retries).toHaveLength(1);
    const retryTerminal = await waitForRunTerminal(heartbeat, retries[0]!.id);
    expect(retryTerminal.status).toBe("succeeded");
    expect(sessionsSeen).toEqual([null, null]);
    expect(contextsSeen[1]?.paperclipSessionHandoffMarkdown).toContain("session exceeded 360 messages");
  });

  it("respects explicit maxSessionMessages override on P0-31 continuations without applying 2x grace", async () => {
    const fixture = await seedPiAgent(db, { heartbeat: { sessionCompaction: { maxSessionMessages: 2 } } });
    const session = await writeSessionFile(3);
    tempDirs.push(session.dir);
    await db.insert(heartbeatRuns).values({
      companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "failed",
      sessionIdAfter: session.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId },
    });
    const decision = await evaluateTurnBudgetContinuationRotation(db, {
      agent: fixture.agent, issueId: fixture.issueId, missionId: fixture.missionId, sessionId: session.file,
    });
    expect(decision).toMatchObject({ rotate: true, kind: "session_compaction", reason: "session exceeded 2 messages" });
  });

  it("rotates non-continuation pi_local runs on 181 messages, 310k turn context, >= 72h age, and forceFreshSession", async () => {
    const fixture = await seedPiAgent(db);
    const msgs181 = await writeSessionFile(181);
    const msgs5 = await writeSessionFile(5);
    const msgsAge = await writeSessionFile(5);
    tempDirs.push(msgs181.dir, msgs5.dir, msgsAge.dir);
    const now = Date.now();
    await db.insert(heartbeatRuns).values([
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "succeeded", sessionIdAfter: msgs181.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId } },
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "succeeded", sessionIdAfter: msgs5.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId }, usageJson: { lastTurnContextTokens: 310_000, peakTurnContextTokens: 310_000, rawInputTokens: 10_000, rawCachedInputTokens: 0, rawOutputTokens: 10 } },
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "succeeded", sessionIdAfter: msgsAge.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId }, createdAt: new Date(now - 73 * 3600 * 1000) },
      { companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId, status: "succeeded", sessionIdAfter: msgsAge.file, contextSnapshot: { issueId: fixture.issueId, missionId: fixture.missionId }, createdAt: new Date(now) },
    ]);

    expect((await evaluateSessionCompaction(db, { agent: fixture.agent, sessionId: msgs181.file, issueId: fixture.issueId, missionId: fixture.missionId }))).toMatchObject({
      rotate: true, reason: "session exceeded 180 messages",
    });
    expect((await evaluateSessionCompaction(db, { agent: fixture.agent, sessionId: msgs5.file, issueId: fixture.issueId, missionId: fixture.missionId }))).toMatchObject({
      rotate: true, reason: "session turn context reached 310,000 tokens (threshold 300,000)",
    });
    expect((await evaluateSessionCompaction(db, { agent: fixture.agent, sessionId: msgsAge.file, issueId: fixture.issueId, missionId: fixture.missionId }))).toMatchObject({
      rotate: true, reason: "session age reached 73 hours",
    });

    const freshSession = await writeSessionFile(5);
    tempDirs.push(freshSession.dir);
    await db.insert(agentTaskSessions).values({
      companyId: fixture.companyId, agentId: fixture.agentId, adapterType: "pi_local",
      taskKey: `mission:${fixture.missionId}`, sessionParamsJson: { sessionId: freshSession.file }, sessionDisplayId: freshSession.file,
    });
    const seenSessionIds: Array<string | null> = [];
    executeSpy.mockImplementation(async (input: { runtime: { sessionId: string | null } }) => {
      seenSessionIds.push(input.runtime.sessionId);
      return { ...successfulAdapterResult(), sessionId: freshSession.file };
    });
    const heartbeat = heartbeatService(db);
    const freshRun = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`, forceFreshSession: true,
    }, "manual", { actorId: "test", actorType: "system" });
    const finalized = await waitForRunTerminal(heartbeat, freshRun!.id);
    expect(finalized.status).toBe("succeeded");
    expect(seenSessionIds).toEqual([null]);
  });

  it("keeps P0-31 fail-closed guards enforced for missing-checkpoint and cwd-mismatch", async () => {
    const fixture = await seedPiAgent(db);
    const missing = await writeSessionFile(10);
    const cwdMismatch = await writeSessionFile(10);
    tempDirs.push(missing.dir, cwdMismatch.dir);
    const heartbeat = heartbeatService(db);

    executeSpy.mockImplementation(async (input) => turnBudgetFailure(missing.file, adapterWorkspaceCwd(input)));
    const r1 = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    await waitForRunTerminal(heartbeat, r1!.id);
    const c1 = await waitForChildRuns(db, r1!.id);
    expect(c1).toHaveLength(1);
    executeSpy.mockClear();
    await fs.rm(missing.file, { force: true });
    const t1 = await waitForRunTerminal(heartbeat, c1[0]!.id);
    expect(t1).toMatchObject({ status: "failed", errorCode: "turn_budget_continuation_checkpoint_invalid" });
    expect(executeSpy).not.toHaveBeenCalled();

    executeSpy.mockImplementation(async (input) => turnBudgetFailure(cwdMismatch.file, adapterWorkspaceCwd(input)));
    const r2 = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    await waitForRunTerminal(heartbeat, r2!.id);
    const c2 = await waitForChildRuns(db, r2!.id);
    expect(c2).toHaveLength(1);
    const ctx = { ...(c2[0]!.contextSnapshot ?? {}) } as Record<string, unknown>;
    const cp = ctx.turnBudgetContinuationCheckpoint as Record<string, unknown>;
    const wrongCwd = path.join(cwdMismatch.dir, "other-cwd");
    ctx.turnBudgetContinuationCheckpoint = { ...cp, cwd: wrongCwd, sessionParams: { ...(cp.sessionParams as Record<string, unknown>), cwd: wrongCwd } };
    await db.update(heartbeatRuns).set({ contextSnapshot: ctx, updatedAt: new Date() }).where(eq(heartbeatRuns.id, c2[0]!.id));
    executeSpy.mockClear();
    const t2 = await waitForRunTerminal(heartbeat, c2[0]!.id);
    expect(t2).toMatchObject({ status: "failed", errorCode: "turn_budget_continuation_checkpoint_invalid" });
    expect(executeSpy).not.toHaveBeenCalled();
  });
});
