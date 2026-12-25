import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, instanceSettings, issues, missionAgentRuntimes, missions,
} from "@paperwork/db";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));
import { heartbeatService } from "../services/heartbeat.ts";
import { lifecycleInFlightClause } from "../services/heartbeat-finalization/lifecycle-active.js";
import { recoverTerminalUnsettledRuns } from "../services/heartbeat-finalization/recovery.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
const CHECKPOINT_INVALID = "turn_budget_continuation_checkpoint_invalid";
const HELD_STATUSES = ["starting", "ready", "busy", "stopping"];

async function seed(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Runtime Release", issuePrefix: `RR${companyId.slice(0, 8)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Runtime Release Agent", role: "engineer", status: "active",
    adapterType: "pi_local", adapterConfig: {}, permissions: {}, runtimeConfig: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Runtime release mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Runtime release issue", status: "todo",
    assigneeAgentId: agentId, identifier: `RR-${companyId.slice(0, 3)}`,
  });
  return { companyId, agentId, missionId, issueId };
}

async function inFlightRunCount(db: Db, agentId: string) {
  const clause = await lifecycleInFlightClause(db);
  return (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.agentId, agentId), clause))).length;
}

async function heldRuntimes(db: Db, runId: string) {
  const rows = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.lastRunId, runId));
  return rows.filter((row) => HELD_STATUSES.includes(row.status) && row.stoppedAt === null);
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = await read();
  }
  return value;
}

describeEmbeddedPostgres("turn-budget continuation checkpoint failure releases held mission runtimes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-turn-budget-runtime-release-");
    db = createDb(tempDb.connectionString);
    await db.insert(instanceSettings).values({ singletonKey: "default", general: {}, experimental: { enableHeartbeatFinalizationV1: true } } as never);
  }, 60_000);
  afterEach(async () => {
    executeSpy.mockReset();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  afterAll(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    await tempDb?.cleanup();
  });

  it("releases the dispatch-rejected continuation's mission runtime so it settles and frees the slot", async () => {
    const fixture = await seed(db);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-runtime-release-"));
    tempDirs.push(dir);
    const sessionFile = path.join(dir, "session.jsonl");
    await fs.writeFile(sessionFile, [
      JSON.stringify({ type: "session", id: "s1" }),
      JSON.stringify({ type: "message", id: "m0", role: "user" }),
    ].join("\n"), "utf8");
    executeSpy.mockImplementation(async (input: { context?: Record<string, unknown> }) => {
      const workspace = (input.context?.paperclipWorkspace ?? {}) as Record<string, unknown>;
      const cwd = typeof workspace.cwd === "string" && workspace.cwd ? workspace.cwd : "/tmp";
      return {
        ...successfulAdapterResult(), exitCode: 1, errorMessage: "turn budget exhausted", errorCode: "turn_budget_exceeded",
        sessionId: sessionFile, sessionParams: { sessionId: sessionFile, cwd }, sessionDisplayId: sessionFile,
      };
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected run");
    await waitForRunTerminal(heartbeat, run.id);
    const children = await waitFor(
      () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id)),
      (rows) => rows.length > 0,
    );
    expect(children).toHaveLength(1);
    executeSpy.mockClear();
    await fs.rm(sessionFile, { force: true });

    const child = await waitForRunTerminal(heartbeat, children[0]!.id);
    expect(child).toMatchObject({ status: "failed", errorCode: CHECKPOINT_INVALID, processPid: null });
    expect(executeSpy).not.toHaveBeenCalled();
    const [runtime] = await waitFor(
      () => db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.lastRunId, child.id)),
      (rows) => rows.length > 0 && !HELD_STATUSES.includes(rows[0]!.status),
    );
    expect(runtime).toBeDefined();
    expect(HELD_STATUSES).not.toContain(runtime!.status);
    expect(runtime!.lastRunStatus).toBe("failed");
    const settled = await waitFor(() => heartbeat.getRun(child.id), (row) => row?.settledAt != null);
    expect(settled?.finalizationVersion).toBe(1);
    expect(settled?.settledAt).not.toBeNull();
    expect(await inFlightRunCount(db, fixture.agentId)).toBe(0);
  });

  async function seedStuckRun(processPid: number | null) {
    const fixture = await seed(db);
    const finishedAt = new Date("2026-03-20T00:00:00.000Z");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId: fixture.companyId, agentId: fixture.agentId, issueId: fixture.issueId,
      invocationSource: "on_demand", status: "failed", errorCode: CHECKPOINT_INVALID,
      executionScopeKind: "mission_nonworkflow", finalizationVersion: 1, executionEpoch: 0,
      executionToken: randomUUID(), executorOwnerId: "default", executorOwnerLeaseEpoch: 1,
      executorOwnerLeaseToken: randomUUID(), executorOwnerReleasedAt: new Date(finishedAt.getTime() - 1000),
      terminalOutcome: "failed", terminalDecisionSource: `heartbeat_status:failed:${CHECKPOINT_INVALID}`,
      processPid, finishedAt, updatedAt: finishedAt, settledAt: null,
      contextSnapshot: { missionId: fixture.missionId, issueId: fixture.issueId },
    } as never);
    await db.insert(missionAgentRuntimes).values({
      companyId: fixture.companyId, missionId: fixture.missionId, agentId: fixture.agentId, adapterType: "pi_local",
      runtimeKey: `test:${fixture.missionId}:${fixture.agentId}`, status: "busy", lastRunId: runId, stoppedAt: null,
    });
    return { ...fixture, runId };
  }

  it("heals a pre-existing busy runtime held by a terminal checkpoint-invalid run on the recovery sweep", async () => {
    const stuck = await seedStuckRun(null);
    expect(await inFlightRunCount(db, stuck.agentId)).toBe(1);

    await recoverTerminalUnsettledRuns(db, new Date("2026-03-20T00:10:00.000Z"), 5 * 60 * 1000);

    expect(await heldRuntimes(db, stuck.runId)).toHaveLength(0);
    const [runtime] = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.lastRunId, stuck.runId));
    expect(runtime).toMatchObject({ status: "crashed", lastRunStatus: "failed", lastError: CHECKPOINT_INVALID });
    const [settled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stuck.runId));
    expect(settled?.settledAt).not.toBeNull();
    expect(await inFlightRunCount(db, stuck.agentId)).toBe(0);
  });

  it("keeps fail-closed when the checkpoint-invalid run recorded an adapter process", async () => {
    const stuck = await seedStuckRun(424242);

    await recoverTerminalUnsettledRuns(db, new Date("2026-03-20T00:10:00.000Z"), 5 * 60 * 1000);

    expect(await heldRuntimes(db, stuck.runId)).toHaveLength(1);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, stuck.runId));
    expect(run?.settledAt).toBeNull();
  });
});
