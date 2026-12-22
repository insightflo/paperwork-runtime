// [파일 목적] 주기 orphan-reaper 스윕의 issue done 직후 자식 종료 grace 계약 검증(DONE-CHILD-EXIT-2).
//   done grace 안이면 run 을 running 으로 두고, grace 경과·cancelled 는 기존 즉시 종료를 유지한다.
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createDb, agents, agentWakeupRequests, companies, heartbeatRuns, issues } from "@paperwork/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported)
  console.warn(
    `Skipping orphan-reaper done grace test: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );

type Db = ReturnType<typeof createDb>;
// 운영 주기 스윕과 같은 형태: staleThresholdMs > 0 (5분 recovery lane).
const PERIODIC_SWEEP = { staleThresholdMs: 5 * 60 * 1000, activeExecutionTimeoutMs: 0, queuedStaleThresholdMs: 0 };

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 98766,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
  }) as unknown as ChildProcess & { killed: boolean };
  const kill = vi.fn((_signal?: NodeJS.Signals) => {
    child.killed = true;
    return true;
  });
  child.kill = kill as ChildProcess["kill"];
  return { child, kill };
}

async function seedRunWithTerminalIssue(db: Db, status: "done" | "cancelled", terminalAgoMs: number) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  const wakeupRequestId = randomUUID();
  const issuePrefix = `DG${companyId.replace(/-/g, "").slice(0, 4).toUpperCase()}`;
  const now = new Date();
  const terminalAt = new Date(now.getTime() - terminalAgoMs);

  await db.insert(companies).values({
    id: companyId,
    name: "Orphan reaper done grace",
    issuePrefix,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Runner",
    role: "engineer",
    status: "running",
    adapterType: "process",
    adapterConfig: { command: "/bin/true" },
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier: `${issuePrefix}-1`,
    title: "Issue terminal while adapter child wraps up",
    status,
    priority: "medium",
    assigneeAgentId: agentId,
    issueNumber: 1,
    ...(status === "done" ? { completedAt: terminalAt } : { cancelledAt: terminalAt }),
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
    usageJson: { model: "swe-2-1-medium" },
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return { runId };
}

async function getRun(db: Db, runId: string) {
  return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null);
}

describeEmbeddedPostgres("orphan reaper post-done child exit grace", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reaper-done-grace-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(() => {
    runningProcesses.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    runningProcesses.clear();
    if (db) {
      await waitForHeartbeatExecutionsToDrain(db).catch(() => {});
      await db.$client.end({ timeout: 5 }).catch(() => {});
    }
    await tempDb?.cleanup();
  });

  it("leaves a recently-done run running so the child can exit cleanly within grace", async () => {
    const { runId } = await seedRunWithTerminalIssue(db, "done", 20_000);
    const { child, kill } = fakeChild();
    runningProcesses.set(runId, { child, graceSec: 1 });

    await heartbeatService(db).reapOrphanedRuns(PERIODIC_SWEEP);

    expect(kill).not.toHaveBeenCalled();
    expect(runningProcesses.has(runId)).toBe(true);
    expect(await getRun(db, runId)).toMatchObject({ status: "running", errorCode: null });
  }, 10_000);

  it("terminates a still-alive child once the done grace has elapsed", async () => {
    const { runId } = await seedRunWithTerminalIssue(db, "done", 90_000);
    const { child, kill } = fakeChild();
    runningProcesses.set(runId, { child, graceSec: 1 });

    await heartbeatService(db).reapOrphanedRuns(PERIODIC_SWEEP);

    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    expect(runningProcesses.has(runId)).toBe(false);
    expect(await getRun(db, runId)).toMatchObject({ status: "succeeded", errorCode: "issue_done_child_not_exited" });
  }, 10_000);

  it("honors PAPERCLIP_ORPHAN_REAPER_DONE_GRACE_MS when it shortens the grace", async () => {
    vi.stubEnv("PAPERCLIP_ORPHAN_REAPER_DONE_GRACE_MS", "5000");
    const { runId } = await seedRunWithTerminalIssue(db, "done", 20_000);
    const { child, kill } = fakeChild();
    runningProcesses.set(runId, { child, graceSec: 1 });

    await heartbeatService(db).reapOrphanedRuns(PERIODIC_SWEEP);

    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    expect(await getRun(db, runId)).toMatchObject({ status: "succeeded", errorCode: "issue_done_child_not_exited" });
  }, 10_000);

  it("still terminates a cancelled issue's child immediately without done grace", async () => {
    const { runId } = await seedRunWithTerminalIssue(db, "cancelled", 1_000);
    const { child, kill } = fakeChild();
    runningProcesses.set(runId, { child, graceSec: 1 });

    await heartbeatService(db).reapOrphanedRuns(PERIODIC_SWEEP);

    expect(kill.mock.calls[0]).toEqual(["SIGTERM"]);
    expect(runningProcesses.has(runId)).toBe(false);
    expect(await getRun(db, runId)).toMatchObject({ status: "cancelled", errorCode: "issue_done_child_not_exited" });
  }, 10_000);
});
