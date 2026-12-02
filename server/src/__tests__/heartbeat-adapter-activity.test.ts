import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
} from "@paperclipai/db";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { approvalWaitFixtures } from "./helpers/approval-wait-fixtures.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const ACTIVE_TIMEOUT_MS = 900_000;
const SWEEP_OPTS = { activeExecutionTimeoutMs: ACTIVE_TIMEOUT_MS, queuedStaleThresholdMs: 0 } as const;

type Db = ReturnType<typeof createDb>;

async function seedExecutionFixture(db: Db, adapterType: "pi_local" | "devin_local" = "pi_local") {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const prefix = `AA${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  await db.insert(companies).values({
    id: companyId,
    name: "Adapter Activity Co",
    issuePrefix: prefix,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Adapter Activity Agent",
    role: "engineer",
    status: "active",
    adapterType,
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "Adapter activity mission",
    status: "active",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    title: "Adapter activity issue",
    status: "todo",
    assigneeAgentId: agentId,
    identifier: `${prefix}-1`,
  });
  return { companyId, agentId, missionId, issueId };
}

async function waitForAdapterInput(): Promise<AdapterExecutionContext> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const input = executeSpy.mock.calls[0]?.[0] as AdapterExecutionContext | undefined;
    if (input) return input;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for adapter execution");
}

async function readRun(db: Db, runId: string) {
  const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  return row ?? null;
}

describeEmbeddedPostgres("heartbeat adapter activity liveness", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let fixtures: ReturnType<typeof approvalWaitFixtures>;
  const childProcesses = new Set<ChildProcess>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-adapter-activity-");
    db = createDb(tempDb.connectionString);
    fixtures = approvalWaitFixtures(db);
  }, 60_000);

  afterEach(async () => {
    executeSpy.mockReset();
    runningProcesses.clear();
    for (const child of childProcesses) child.kill("SIGKILL");
    childProcesses.clear();
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it.each([
    ["pi_local", "stdout_chunk"],
    ["devin_local", "stderr_chunk"],
  ] as const)("keeps a silent %s active execution alive after %s and throttles rapid activity writes", async (adapterType, chunkSignal) => {
    const fixture = await seedExecutionFixture(db, adapterType);
    let releaseAdapter!: () => void;
    const adapterGate = new Promise<void>((resolve) => { releaseAdapter = resolve; });
    executeSpy.mockImplementation(async () => {
      await adapterGate;
      return successfulAdapterResult();
    });
    const heartbeat = heartbeatService(db);
    const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
      issueId: fixture.issueId,
      missionId: fixture.missionId,
      taskKey: `mission:${fixture.missionId}`,
    }, "manual", { actorId: "test", actorType: "system" });
    if (!run) throw new Error("expected heartbeat run");
    const input = await waitForAdapterInput();

    try {
      expect(input.onActivity).toBeTypeOf("function");
      const staleSince = new Date(Date.now() - ACTIVE_TIMEOUT_MS - 1_000);
      await db.update(heartbeatRuns).set({ startedAt: staleSince, updatedAt: staleSince })
        .where(eq(heartbeatRuns.id, run.id));

      await input.onActivity?.(chunkSignal);
      const touched = await readRun(db, run.id);
      expect(touched?.startedAt.getTime()).toBe(staleSince.getTime());
      expect(touched?.updatedAt.getTime()).toBeGreaterThan(staleSince.getTime());

      const activeSweep = await heartbeat.reapOrphanedRuns(SWEEP_OPTS);
      expect(activeSweep.reaped).toBe(0);
      expect((await readRun(db, run.id))?.status).toBe("running");

      const throttleMarker = new Date(Date.now() - 5_000);
      await db.update(heartbeatRuns).set({ updatedAt: throttleMarker })
        .where(eq(heartbeatRuns.id, run.id));
      for (let index = 0; index < 8; index += 1) {
        await input.onActivity?.(index % 2 === 0 ? "tool_execution_start" : "tool_execution_end");
      }
      expect((await readRun(db, run.id))?.updatedAt.getTime()).toBe(throttleMarker.getTime());
    } finally {
      releaseAdapter();
      await waitForRunTerminal(heartbeat, run.id).catch(() => null);
    }
    expect((await readRun(db, run.id))?.status).toBe("succeeded");
  });

  it("still reaps a silent run at 900s when neither stdout nor adapter activity arrives", async () => {
    const { companyId, agentId, issueId } = await fixtures.seedBase();
    const { runId } = await fixtures.seedRun({ companyId, agentId, issueId, status: "running" });
    const silentSince = new Date(Date.now() - ACTIVE_TIMEOUT_MS - 1_000);
    await db.update(heartbeatRuns).set({ startedAt: silentSince, updatedAt: silentSince })
      .where(eq(heartbeatRuns.id, runId));
    const child = spawn("sleep", ["60"]);
    childProcesses.add(child);
    runningProcesses.set(runId, { child, graceSec: 1 });

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const row = await readRun(db, runId);
    expect(row?.status).toBe("timed_out");
    expect(row?.errorCode).toBe("execution_stale_timeout");
    expect(row?.error).toContain("900s");
  });
});
