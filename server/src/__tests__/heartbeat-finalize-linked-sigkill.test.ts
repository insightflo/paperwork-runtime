import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createDb, agents, agentWakeupRequests, companies, heartbeatRuns, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported
  ? describe
  : describe.skip;

if (!embeddedPostgresSupport.supported)
  console.warn(
    `Skipping heartbeat linked-run SIGKILL escalation test: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );

type Db = ReturnType<typeof createDb>;
type FakeChild = ChildProcess & {
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

function fakeChild() {
  const emitter = new EventEmitter();
  const child = Object.assign(emitter, {
    pid: 98765,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as FakeChild;
  const kill = vi.fn((_signal?: NodeJS.Signals) => {
    child.killed = true;
    return true;
  });
  child.kill = kill as FakeChild["kill"];
  return { child, kill };
}

async function seedRunningLinkedRun(db: Db) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const issuePrefix = `SK${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  const now = new Date();

  await db.insert(companies).values({
    id: companyId,
    name: "Linked run SIGKILL escalation",
    issuePrefix,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Runner",
    role: "engineer",
    status: "running",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier: `${issuePrefix}-1`,
    title: "Issue completed while child remains alive",
    status: "in_progress",
    priority: "medium",
    assigneeAgentId: agentId,
    issueNumber: 1,
  });
  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId },
    status: "claimed",
    runId,
    claimedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(heartbeatRuns).values({
    id: runId,
    companyId,
    agentId,
    issueId,
    invocationSource: "assignment",
    triggerDetail: "system",
    status: "running",
    wakeupRequestId,
    contextSnapshot: { issueId },
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  return { companyId, agentId, issueId, runId, wakeupRequestId };
}

describeEmbeddedPostgres("heartbeat linked-run SIGKILL escalation", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-linked-sigkill-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => {
    runningProcesses.clear();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    runningProcesses.clear();
    await tempDb?.cleanup();
  });

  it("escalates a tracked child whose killed flag is true but whose process never exited", async () => {
    const fixture = await seedRunningLinkedRun(db);
    const { child, kill } = fakeChild();
    runningProcesses.set(fixture.runId, { child, graceSec: 1 });

    const heartbeat = heartbeatService(db);
    const result = await heartbeat.finalizeLinkedRunsForIssueStatus({
      issueId: fixture.issueId,
      companyId: fixture.companyId,
      status: "done",
      linkedRunIds: [fixture.runId],
    });

    expect(result).toEqual({ finalized: 1, runIds: [fixture.runId] });
    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    expect(runningProcesses.has(fixture.runId)).toBe(false);

    const deadline = Date.now() + 2_000;
    while (kill.mock.calls.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    const run = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, fixture.runId))
      .then((rows) => rows[0] ?? null);
    expect(run).toMatchObject({ status: "succeeded", errorCode: null });
  }, 5_000);
});
