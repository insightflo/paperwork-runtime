import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agentWakeupRequests, agents, companies, heartbeatRuns, heartbeatRunEvents, issues, missions } from "@paperclipai/db";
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

async function seed(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Fuse Co", issuePrefix: `FS${companyId.slice(0, 3)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Fuse Agent", role: "engineer", status: "active",
    adapterType: "pi_local",
    adapterConfig: { fallback: { command: "fallback-command", order: [{ command: "fallback-command" }] } },
    runtimeConfig: {}, permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Fuse mission", status: "active" });
  await db.insert(issues).values({
    id: issueId, companyId, missionId, title: "Fuse issue", status: "todo",
    assigneeAgentId: agentId, identifier: `FS-${companyId.slice(0, 3)}`,
  });
  return { companyId, agentId, missionId, issueId };
}

function fuseFailure(errorMessage: string) {
  return {
    ...successfulAdapterResult(),
    exitCode: 1,
    errorCode: "per_call_time_fuse_exceeded",
    errorMessage,
  };
}

async function invokeAndSettle(db: Db, fixture: Awaited<ReturnType<typeof seed>>) {
  const heartbeat = heartbeatService(db);
  const run = await heartbeat.invoke(fixture.agentId, "on_demand", {
    issueId: fixture.issueId,
    missionId: fixture.missionId,
    taskKey: `mission:${fixture.missionId}`,
  }, "manual", { actorId: "test", actorType: "system" });
  if (!run) throw new Error("expected run");
  const terminal = await waitForRunTerminal(heartbeat, run.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { heartbeat, run, terminal };
}

describeEmbeddedPostgres("typed fuse failure is non-retryable", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-fuse-nonretry-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => {
    executeSpy.mockReset();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("does not queue an automatic adapter fallback after a typed fuse failure", async () => {
    const fixture = await seed(db);
    executeSpy.mockImplementation(async () => fuseFailure("per-call time fuse exceeded"));
    const { run, terminal } = await invokeAndSettle(db, fixture);
    expect(terminal.errorCode).toBe("per_call_time_fuse_exceeded");
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successors).toHaveLength(0);
    const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, fixture.agentId));
    expect(wakes.filter((wake) => wake.reason === "adapter_fallback" || wake.reason === "adapter_failed_retry")).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it("does not classify a typed fuse failure as transient overload from message text", async () => {
    const fixture = await seed(db);
    executeSpy.mockImplementation(async () => fuseFailure("429 too many requests: provider overloaded while fuse aborted the call"));
    const { run, terminal } = await invokeAndSettle(db, fixture);
    expect(terminal.errorCode).toBe("per_call_time_fuse_exceeded");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, run.id));
    expect(events.some((event) => event.message?.includes("transient server overload"))).toBe(false);
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successors).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it("does not classify typed continuation outcomes as transient overload from message text", async () => {
    const fixture = await seed(db);
    executeSpy.mockImplementation(async () => ({
      ...successfulAdapterResult(),
      exitCode: 1,
      errorCode: "turn_budget_continuation_checkpoint_invalid",
      errorMessage: "503 service unavailable: checkpoint rejected",
    }));
    const { run, terminal } = await invokeAndSettle(db, fixture);
    expect(terminal.errorCode).toBe("turn_budget_continuation_checkpoint_invalid");
    const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, run.id));
    expect(events.some((event) => event.message?.includes("transient server overload"))).toBe(false);
    const successors = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, run.id));
    expect(successors).toHaveLength(0);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });
});
