// [PROVIDER-OUTAGE-FAILOVER S2b] blocked-primary 로 대기 중인 queued run 은 stale_queued 실패로
// 정산되지 않는다(블록 단독 사유로는). 스스로 후계 run/unblock 액션/queue 전이도 만들지 않는다.
// 반대로 블록이 없는 stale run 은 기존대로 stale_queued 로 실패한다(과잉 보호 금지).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, heartbeatRuns, issues, type Db } from "@paperwork/db";
import { createHeartbeatQueuedStaleRecovery } from "../services/heartbeat-queued-stale-recovery.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);

afterAll(async () => {
  await opened?.close();
});

const PRIMARY_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const FALLBACK_KEY = { adapterType: "claude_local", provider: "zhipu", model: "glm-5.3-flash" };

async function seedStaleQueuedRun(adapterConfig: Record<string, unknown>) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  const issueId = randomUUID();
  const staleAt = new Date(Date.now() - 60_000);
  await db.insert(companies).values({
    id: companyId, name: "Blocked stale co", issuePrefix: `BS${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Blocked stale runner", role: "engineer", status: "active",
    adapterType: "claude_local", adapterConfig, runtimeConfig: {}, permissions: {},
  });
  await db.insert(issues).values({
    id: issueId, companyId, identifier: `BS-${companyId.slice(0, 8)}`, title: "Blocked stale issue", status: "in_progress", assigneeAgentId: agentId,
  });
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, issueId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
    contextSnapshot: { taskKey: `issue:${issueId}`, issueId }, createdAt: staleAt, updatedAt: staleAt,
  });
  return { companyId, agentId, runId, issueId };
}

function makeRecovery() {
  const effects = { promoterCalls: 0, releases: 0, queueEvents: [] as Array<Record<string, unknown>>, runEventPayloads: [] as Array<Record<string, unknown>> };
  const recovery = createHeartbeatQueuedStaleRecovery({
    db,
    activeExecutionTimeoutMs: 0,
    withAgentStartLock: (_agentId, fn) => fn(),
    startNextQueuedRunForAgent: async (agentId) => {
      effects.promoterCalls += 1;
      // blocked-primary 클레임은 not_claimed 로 끝난다(대기) — 프로모터가 run 을 시작하지 못한다.
      return null;
    },
    countActiveRunsForAgent: async () => 0,
    maxConcurrentRuns: () => 1,
    hasActiveExecution: () => false,
    hasLiveTrackedChild: () => false,
    resolveActiveExecutionTimeoutMs: async () => 0,
    setRunStatus: async (conn, runId, status, patch, opts) => await conn.update(heartbeatRuns)
      .set({ status, ...patch, updatedAt: new Date() })
      .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.status, opts.expectedStatuses[0] ?? "queued")))
      .returning().then((rows) => rows[0] ?? null),
    publishRunStatus: () => {},
    nextRunEventSeq: async () => 1,
    appendRunEvent: async (_run, _seq, event) => { effects.runEventPayloads.push(event.payload ?? {}); },
    releaseIssueExecutionAndPromote: async () => { effects.releases += 1; },
    getRun: (runId) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null),
    settleHeartbeatAfterExecution: async () => ({}),
    finalizeAgentStatus: async () => ({}),
    recordQueueTransitionEvent: async (input) => { effects.queueEvents.push(input as Record<string, unknown>); return input; },
  });
  return { recovery, effects };
}

const noFallbackConfig = { command: "claude", provider: "anthropic", model: "claude-primary-model" };
const withFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
};

describe("queued-stale recovery with a blocked primary", () => {
  beforeEach(() => globalUsageLimitGate.clear());

  it("keeps the run waiting when the blocked primary has no fallback (not stale_queued)", async () => {
    const seeded = await seedStaleQueuedRun(noFallbackConfig);
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "quota_exhausted" });
    const { recovery, effects } = makeRecovery();

    const result = await recovery.recover(1_000);
    expect(result.reapedRunIds).toEqual([]);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(run?.status).toBe("queued");
    expect(run?.errorCode).toBeNull();
    expect(run?.finishedAt).toBeNull();
    // 스스로 후계 run/unblock 액션/queue 전이를 만들지 않는다.
    expect(effects.queueEvents).toHaveLength(0);
    expect(effects.releases).toBe(0);
    expect(effects.runEventPayloads).toHaveLength(0);
    const successors = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, seeded.runId));
    expect(successors).toHaveLength(0);
    const wakes = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, seeded.companyId));
    expect(wakes).toHaveLength(0);
    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(issue?.status).toBe("in_progress");
  });

  it("keeps the run waiting when every configured target is blocked", async () => {
    const seeded = await seedStaleQueuedRun(withFallbackConfig);
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    globalUsageLimitGate.recordProviderUnavailable(FALLBACK_KEY, { reason: "entitlement" });
    const { recovery, effects } = makeRecovery();

    const result = await recovery.recover(1_000);
    expect(result.reapedRunIds).toEqual([]);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(run?.status).toBe("queued");
    expect(run?.errorCode).toBeNull();
    expect(effects.queueEvents).toHaveLength(0);
  });

  it("keeps the run waiting while another run holds the post-expiry probe", async () => {
    const seeded = await seedStaleQueuedRun(noFallbackConfig);
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "prober-run", {})).toBe("admitted");
    const { recovery, effects } = makeRecovery();

    const result = await recovery.recover(1_000);
    expect(result.reapedRunIds).toEqual([]);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(run?.status).toBe("queued");
    expect(effects.queueEvents).toHaveLength(0);
    globalUsageLimitGate.releaseProviderProbeForRun("prober-run");
  });

  it("still fails an unblocked stale run as stale_queued (no over-protection)", async () => {
    const seeded = await seedStaleQueuedRun(noFallbackConfig);
    const { recovery, effects } = makeRecovery();

    const result = await recovery.recover(1_000);
    // (이전 테스트가 큐에 남긴 run 들도 같은 스윕에서 정산된다 — 우리 run 이 포함됐는지만 본다.)
    expect(result.reapedRunIds).toContain(seeded.runId);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.runId));
    expect(run).toMatchObject({ status: "failed", errorCode: "stale_queued" });
    expect(effects.queueEvents.some((event) => event.heartbeatRunId === seeded.runId)).toBe(true);
    // 스윕이 실패 전환한 run 들을 정리해 다음 테스트 오염을 막는다.
    await db.delete(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, seeded.companyId)));
  });
});
