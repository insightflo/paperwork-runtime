import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agentWakeupRequests, agents, companies, heartbeatRuns, issues, missions } from "@paperclipai/db";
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

async function writeSessionFile(messageCount: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-turn-budget-"));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, [
    JSON.stringify({ type: "session", id: "s1" }),
    ...Array.from({ length: messageCount }, (_, i) => JSON.stringify({ type: "message", id: `m${i}`, role: "user" })),
  ].join("\n"), "utf8");
  return { dir, file };
}

async function seed(db: Db, maxSessionMessages: number | null) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Turn Budget", issuePrefix: `TB${companyId.slice(0, 3)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Turn Budget Agent",
    role: "engineer",
    status: "active",
    adapterType: "pi_local",
    adapterConfig: {},
    runtimeConfig: maxSessionMessages === null ? {} : { heartbeat: { sessionCompaction: { maxSessionMessages } } },
    permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Turn budget mission", status: "active" });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    title: "Turn budget issue",
    status: "todo",
    assigneeAgentId: agentId,
    identifier: `TB-${companyId.slice(0, 3)}`,
  });
  return { companyId, agentId, missionId, issueId };
}

function turnBudgetFailure(sessionFile: string, cwd = "/tmp") {
  return {
    ...successfulAdapterResult(),
    exitCode: 1,
    errorMessage: "turn budget exhausted",
    errorCode: "turn_budget_exceeded",
    sessionId: sessionFile,
    sessionParams: { sessionId: sessionFile, cwd },
    sessionDisplayId: sessionFile,
  };
}

function adapterWorkspaceCwd(input: unknown) {
  const context = (input as { context?: Record<string, unknown> }).context ?? {};
  const workspace = typeof context.paperclipWorkspace === "object" && context.paperclipWorkspace !== null
    ? context.paperclipWorkspace as Record<string, unknown>
    : {};
  return typeof workspace.cwd === "string" && workspace.cwd.length > 0 ? workspace.cwd : "/tmp";
}

describeEmbeddedPostgres("heartbeat turn-budget continuation admission", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-turn-budget-continuation-");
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

  it("does not enqueue or invoke a continuation when the prospective session is over the message cap", async () => {
    const fixture = await seed(db, 2);
    const session = await writeSessionFile(3);
    tempDirs.push(session.dir);
    executeSpy.mockImplementation(async (input) => turnBudgetFailure(session.file, adapterWorkspaceCwd(input)));
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    const terminal = await waitForRunTerminal(heartbeat, run.id);
    expect(terminal.errorCode).toBe("turn_budget_exceeded");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(retries).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const stored = await heartbeat.getRun(run.id);
    const admission = stored?.contextSnapshot?.turnBudgetContinuationAdmission as Record<string, unknown> | undefined;
    expect(admission).toMatchObject({ outcome: "blocked", cause: "turn_budget_continuation_would_rotate" });
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, "adapter_failed_retry"));
    expect(wakes).toHaveLength(0);
  });

  it("admits exactly one same-session continuation at or below the cap", async () => {
    const fixture = await seed(db, 2);
    const session = await writeSessionFile(2);
    tempDirs.push(session.dir);
    const sessionsSeen: Array<string | null> = [];
    executeSpy.mockImplementation(async (input: { runtime: { sessionId: string | null } }) => {
      sessionsSeen.push(input.runtime.sessionId);
      if (sessionsSeen.length === 1) return turnBudgetFailure(session.file, adapterWorkspaceCwd(input));
      return { ...successfulAdapterResult(), sessionId: session.file, sessionParams: { sessionId: session.file, cwd: adapterWorkspaceCwd(input) }, sessionDisplayId: session.file };
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const deadline = Date.now() + 5_000;
    let retries: typeof heartbeatRuns.$inferSelect[] = [];
    while (Date.now() < deadline) {
      retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      if (retries.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(retries).toHaveLength(1);
    const retryTerminal = await waitForRunTerminal(heartbeat, retries[0]!.id);
    expect(retryTerminal.status).toBe("succeeded");
    expect(sessionsSeen).toEqual([null, session.file]);
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  it("revalidates a queued continuation and does not invoke the adapter after the checkpoint is deleted", async () => {
    const fixture = await seed(db, 40);
    const session = await writeSessionFile(2);
    tempDirs.push(session.dir);
    executeSpy.mockImplementation(async (input) => turnBudgetFailure(session.file, adapterWorkspaceCwd(input)));
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const deadline = Date.now() + 5_000;
    let retries: typeof heartbeatRuns.$inferSelect[] = [];
    while (Date.now() < deadline) {
      retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      if (retries.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(retries).toHaveLength(1);
    executeSpy.mockClear();
    await fs.rm(session.file, { force: true });
    const retryTerminal = await waitForRunTerminal(heartbeat, retries[0]!.id);
    expect(retryTerminal.status).toBe("failed");
    expect(retryTerminal.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
    expect(executeSpy).not.toHaveBeenCalled();
    const secondGeneration = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, retries[0]!.id));
    expect(secondGeneration).toHaveLength(0);
  });
  it("binds and resumes the full real checkpoint when the Pi session path exceeds the display cap", async () => {
    const fixture = await seed(db, 2);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-turn-budget-long-"));
    tempDirs.push(root);
    const nested = path.join(root, "very-long-pi-session-directory-segment-".repeat(4), "nested");
    await fs.mkdir(nested, { recursive: true });
    const file = path.join(nested, "session-with-a-deliberately-long-real-adapter-checkpoint-name.jsonl");
    expect(file.length).toBeGreaterThan(128);
    await fs.writeFile(file, [
      JSON.stringify({ type: "session", id: "s1" }),
      JSON.stringify({ type: "message", id: "m0", role: "user" }),
      JSON.stringify({ type: "message", id: "m1", role: "user" }),
    ].join("\n"), "utf8");
    const sessionsSeen: Array<string | null> = [];
    executeSpy.mockImplementation(async (input: { runtime: { sessionId: string | null } }) => {
      sessionsSeen.push(input.runtime.sessionId);
      if (sessionsSeen.length === 1) return turnBudgetFailure(file, adapterWorkspaceCwd(input));
      return { ...successfulAdapterResult(), sessionId: file, sessionParams: { sessionId: file, cwd: adapterWorkspaceCwd(input) }, sessionDisplayId: file };
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const deadline = Date.now() + 5_000;
    let retries: typeof heartbeatRuns.$inferSelect[] = [];
    while (Date.now() < deadline) {
      retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      if (retries.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(retries).toHaveLength(1);
    expect(retries[0]!.sessionIdBefore).toBe(file);
    const retryTerminal = await waitForRunTerminal(heartbeat, retries[0]!.id);
    expect(retryTerminal.status).toBe("succeeded");
    expect(sessionsSeen).toEqual([null, file]);
  });

  it("rejects a continuation before adapter execution when the admitted checkpoint cwd no longer matches", async () => {
    const fixture = await seed(db, 2);
    const session = await writeSessionFile(2);
    tempDirs.push(session.dir);
    executeSpy.mockImplementation(async (input) => turnBudgetFailure(session.file, adapterWorkspaceCwd(input)));
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const deadline = Date.now() + 5_000;
    let retries: typeof heartbeatRuns.$inferSelect[] = [];
    while (Date.now() < deadline) {
      retries = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
      if (retries.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(retries).toHaveLength(1);
    const child = retries[0]!;
    const childContext = { ...(child.contextSnapshot ?? {}) } as Record<string, unknown>;
    const checkpoint = childContext.turnBudgetContinuationCheckpoint as Record<string, unknown>;
    const wrongCwd = path.join(session.dir, "different-workspace");
    childContext.turnBudgetContinuationCheckpoint = {
      ...checkpoint,
      cwd: wrongCwd,
      sessionParams: { ...(checkpoint.sessionParams as Record<string, unknown>), cwd: wrongCwd },
    };
    await db.update(heartbeatRuns).set({ contextSnapshot: childContext, updatedAt: new Date() }).where(eq(heartbeatRuns.id, child.id));
    executeSpy.mockClear();
    const retryTerminal = await waitForRunTerminal(heartbeat, child.id);
    expect(retryTerminal.status).toBe("failed");
    expect(retryTerminal.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
    expect(executeSpy).not.toHaveBeenCalled();
  });

});
