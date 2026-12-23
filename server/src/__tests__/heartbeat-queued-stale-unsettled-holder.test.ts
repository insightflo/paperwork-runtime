// [WAKE-STARVATION-1224 Stage A] stale_queued 실패 판정의 미정산(finalization v1) 홀더 계약.
// 시작 쪽 슬롯 계수(lifecycleActiveClause)는 settled_at null 종료 run 을 점유로 세지만 회수 쪽
// liveOccupiedSlots 는 세지 않는다 — 자리가 없어 시작도 못한 run 이 같은 스윕에서 stale_queued
// 실패로 정산됐다(2026-12-24 run eab908a3). b/c/f 는 기준 코드에서 실패해야 하고 d/g/i 는
// 오늘 동작을 지키는 보호 시험이다(guard).
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, heartbeatRunFinalizations, heartbeatRuns,
  instanceSettings, issues, operatorDecisions, type Db } from "@paperwork/db";
import { createHeartbeatQueuedStaleRecovery } from "../services/heartbeat-queued-stale-recovery.js";
import { lifecycleActiveClause } from "../services/heartbeat-finalization/lifecycle-active.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

const THRESHOLD_MS = 900_000; // 900s — production default stale threshold
const HOLDER_FRESH_MS = 9 * 60_000; // live incident: holder finished 9 minutes before the failure

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);

afterEach(async () => {
  await db.delete(heartbeatRunFinalizations);
  await db.delete(heartbeatRuns);
  await db.delete(agentWakeupRequests);
  await db.delete(operatorDecisions);
  await db.delete(issues);
  await db.delete(agents);
  await db.delete(companies);
});

afterAll(async () => {
  await opened?.close();
});

async function setFinalizationFlag(enabled: boolean) {
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: enabled } })
    .onConflictDoUpdate({ target: instanceSettings.singletonKey, set: { experimental: { enableHeartbeatFinalizationV1: enabled } } });
}

async function seedAgent(status = "active") {
  const companyId = randomUUID(), agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Unsettled holder co",
    issuePrefix: `UH${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Holder runner", role: "engineer", status,
    adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } }, permissions: {},
  });
  return { companyId, agentId };
}

async function insertUnsettledHolder(companyId: string, agentId: string, input: { finishedAgoMs: number; state?: string }) {
  const runId = randomUUID();
  const finishedAt = new Date(Date.now() - input.finishedAgoMs);
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
    status: "failed", errorCode: "adapter_failed", finalizationVersion: 1, settledAt: null,
    startedAt: new Date(finishedAt.getTime() - 60_000), finishedAt,
    createdAt: new Date(finishedAt.getTime() - 120_000), updatedAt: finishedAt, contextSnapshot: {},
  });
  await db.insert(heartbeatRunFinalizations).values({
    companyId, heartbeatRunId: runId, executionEpoch: 1, executionToken: randomUUID(),
    terminalOutcome: "failed", terminalDecisionSource: "engine", finalizationVersion: 1,
    state: input.state ?? "pending",
  });
  return runId;
}

async function insertStaleQueuedRun(companyId: string, agentId: string, issueId?: string) {
  const runId = randomUUID();
  const at = new Date(Date.now() - THRESHOLD_MS - 60_000);
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, issueId: issueId ?? null, invocationSource: "assignment",
    triggerDetail: "system", status: "queued", contextSnapshot: {}, startedAt: null, processPid: null,
    createdAt: at, updatedAt: at,
  });
  return runId;
}

async function insertStaleOrphanWake(companyId: string, agentId: string) {
  const wakeupRequestId = randomUUID();
  const at = new Date(Date.now() - THRESHOLD_MS - 60_000);
  await db.insert(agentWakeupRequests).values({
    id: wakeupRequestId, companyId, agentId, source: "automation", triggerDetail: "system",
    reason: "issue_assigned", payload: {}, status: "queued", runId: null, createdAt: at, updatedAt: at,
  });
  return wakeupRequestId;
}

function makeRecovery(opts: { startMode?: "attempt" | "start" } = {}) {
  const effects = { promoterCalls: 0, runEventPayloads: [] as Array<Record<string, unknown>> };
  const recovery = createHeartbeatQueuedStaleRecovery({
    db,
    activeExecutionTimeoutMs: 0,
    withAgentStartLock: (_agentId, fn) => fn(),
    startNextQueuedRunForAgent: async (agentId) => {
      effects.promoterCalls += 1;
      if (opts.startMode !== "start") return []; // start attempted, run stays queued
      // simulate the real promoter: it starts the oldest pre-start queued run of the agent
      const [oldest] = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "queued")))
        .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id)).limit(1);
      if (!oldest) return [];
      await db.update(heartbeatRuns).set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
        .where(eq(heartbeatRuns.id, oldest.id));
      return [oldest];
    },
    // honest mirror of the start-side count (countRunningRunsForAgent uses the same clause)
    countActiveRunsForAgent: async (agentId) => {
      const clause = await lifecycleActiveClause(db);
      return (await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.agentId, agentId), clause))).length;
    },
    maxConcurrentRuns: () => 1,
    hasActiveExecution: () => false,
    hasLiveTrackedChild: () => false,
    resolveActiveExecutionTimeoutMs: async () => 0,
    setRunStatus: async (conn, runId, status, patch, opts2) => await conn.update(heartbeatRuns)
      .set({ status, ...patch, updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, opts2.expectedStatuses[0] ?? "queued")))
      .returning().then((rows) => rows[0] ?? null),
    publishRunStatus: () => {},
    nextRunEventSeq: async () => 1,
    appendRunEvent: async (_run, _seq, event) => { effects.runEventPayloads.push(event.payload ?? {}); },
    releaseIssueExecutionAndPromote: async () => ({}),
    getRun: (runId) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null),
    settleHeartbeatAfterExecution: async () => ({}),
    finalizeAgentStatus: async () => ({}),
    recordQueueTransitionEvent: async () => ({}),
  });
  return { recovery, effects };
}

const runRow = (id: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)).then((rows) => rows[0] ?? null);
const wakeRow = (id: string) => db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)).then((rows) => rows[0] ?? null);

describe("queued-stale recovery with an unsettled finalization holder", () => {
  it("[b] keeps a 900s-stale queued run queued behind a fresh unsettled holder, then starts it after settlement", async () => {
    await setFinalizationFlag(true);
    const { companyId, agentId } = await seedAgent();
    const holderId = await insertUnsettledHolder(companyId, agentId, { finishedAgoMs: HOLDER_FRESH_MS });
    const runId = await insertStaleQueuedRun(companyId, agentId);

    const first = makeRecovery({ startMode: "start" });
    const result = await first.recovery.recover(THRESHOLD_MS);

    expect(result.reapedRunIds).toEqual([]);
    expect(await runRow(runId)).toMatchObject({ status: "queued", errorCode: null, finishedAt: null });
    expect(first.effects.promoterCalls).toBe(0); // start-side count saw no free slot

    await db.update(heartbeatRuns).set({ settledAt: new Date() }).where(eq(heartbeatRuns.id, holderId));
    const second = makeRecovery({ startMode: "start" });
    await second.recovery.recover(THRESHOLD_MS);
    expect(second.effects.promoterCalls).toBe(1);
    expect(await runRow(runId)).toMatchObject({ status: "running", errorCode: null });
  });

  it("[c] does not fail any of several stale queued runs behind one unsettled holder", async () => {
    await setFinalizationFlag(true);
    const { companyId, agentId } = await seedAgent();
    await insertUnsettledHolder(companyId, agentId, { finishedAgoMs: HOLDER_FRESH_MS });
    const runIds = [
      await insertStaleQueuedRun(companyId, agentId),
      await insertStaleQueuedRun(companyId, agentId),
      await insertStaleQueuedRun(companyId, agentId),
    ];

    const result = await makeRecovery().recovery.recover(THRESHOLD_MS);

    expect(result.reapedRunIds).toEqual([]);
    for (const runId of runIds) expect(await runRow(runId)).toMatchObject({ status: "queued", errorCode: null });
  });

  it("[f] keeps a stale run-less wake queued behind the same unsettled holder", async () => {
    await setFinalizationFlag(true);
    const { companyId, agentId } = await seedAgent();
    await insertUnsettledHolder(companyId, agentId, { finishedAgoMs: HOLDER_FRESH_MS });
    const wakeId = await insertStaleOrphanWake(companyId, agentId);

    const result = await makeRecovery().recovery.recover(THRESHOLD_MS);

    expect(result.reapedRunIds).toEqual([]);
    expect(await wakeRow(wakeId)).toMatchObject({ status: "queued", runId: null, error: null, finishedAt: null });
  });

  it("[d guard] still fails a stale run when a start was attempted, capacity is free and the run stays queued", async () => {
    await setFinalizationFlag(true);
    const { companyId, agentId } = await seedAgent();
    const runId = await insertStaleQueuedRun(companyId, agentId);

    const { recovery, effects } = makeRecovery(); // attempt mode: start attempted, not started
    const result = await recovery.recover(THRESHOLD_MS);

    expect(result.reapedRunIds).toEqual([runId]);
    expect(await runRow(runId)).toMatchObject({ status: "failed", errorCode: "stale_queued" });
    // base behavior: promote-first attempt + the post-failure restart attempt
    expect(effects.promoterCalls).toBe(2);
    expect(effects.runEventPayloads.some((payload) => payload.promoteFirst === "promoted_not_started")).toBe(true);
  });

  it("[g guard] today's cleanup applies past the 2x threshold bound, for blocked_noncompensable holders and with the flag off", async () => {
    await setFinalizationFlag(true);
    const aged = await seedAgent();
    await insertUnsettledHolder(aged.companyId, aged.agentId, { finishedAgoMs: 2 * THRESHOLD_MS + 60_000 });
    const agedRunId = await insertStaleQueuedRun(aged.companyId, aged.agentId);
    const blocked = await seedAgent();
    await insertUnsettledHolder(blocked.companyId, blocked.agentId, { finishedAgoMs: HOLDER_FRESH_MS, state: "blocked_noncompensable" });
    const blockedRunId = await insertStaleQueuedRun(blocked.companyId, blocked.agentId);

    const first = await makeRecovery().recovery.recover(THRESHOLD_MS);
    expect(first.reapedRunIds.sort()).toEqual([agedRunId, blockedRunId].sort());
    expect(await runRow(agedRunId)).toMatchObject({ status: "failed", errorCode: "stale_queued" });
    expect(await runRow(blockedRunId)).toMatchObject({ status: "failed", errorCode: "stale_queued" });

    await setFinalizationFlag(false);
    const off = await seedAgent();
    await insertUnsettledHolder(off.companyId, off.agentId, { finishedAgoMs: HOLDER_FRESH_MS });
    const offRunId = await insertStaleQueuedRun(off.companyId, off.agentId);
    const second = await makeRecovery().recovery.recover(THRESHOLD_MS);
    expect(second.reapedRunIds).toEqual([offRunId]);
    expect(await runRow(offRunId)).toMatchObject({ status: "failed", errorCode: "stale_queued" });
  });

  it("[i guard] keeps today's behavior for approval waits and paused agents", async () => {
    await setFinalizationFlag(true);
    const paused = await seedAgent("paused");
    const pausedRunId = await insertStaleQueuedRun(paused.companyId, paused.agentId);
    const approval = await seedAgent();
    const issueId = randomUUID();
    await db.insert(issues).values({
      id: issueId, companyId: approval.companyId, identifier: `UH-${approval.companyId.slice(0, 8)}`,
      title: "Approval wait issue", status: "todo", assigneeAgentId: approval.agentId,
    });
    const approvalRunId = await insertStaleQueuedRun(approval.companyId, approval.agentId, issueId);
    await db.insert(operatorDecisions).values({
      companyId: approval.companyId, requestKey: `rk-${randomUUID()}`, requestHash: randomUUID(),
      interactionType: "action", title: "Waiting decision", sourceType: "issue", sourceId: issueId,
      issueId, status: "pending",
      definition: {
        options: [], actions: [], selection: null,
        comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
        approvedScope: [], forbiddenScope: [],
      },
    });

    const { recovery, effects } = makeRecovery();
    const result = await recovery.recover(THRESHOLD_MS);

    // approval wait: protected exactly as today (returns before the capacity judgment)
    expect(await runRow(approvalRunId)).toMatchObject({ status: "queued", errorCode: null, finishedAt: null });
    expect(result.reapedRunIds).toEqual([pausedRunId]);
    expect(await runRow(pausedRunId)).toMatchObject({ status: "failed", errorCode: "stale_queued" });
    expect(effects.promoterCalls).toBe(1); // only the post-failure restart attempt; promote-first skipped both runs
  });
});
