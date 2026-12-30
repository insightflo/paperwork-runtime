// server/src/__tests__/paused-wake-merge-identity.integration.test.ts
//
// [S1-20] paused-agent 대기 wakeup 병합의 task identity 계약(embedded PG).
//   문제: queuePausedAgentWakeupRequest 가 같은 agent/issue 의 대기 행을 찾아 payload 를
//   통째로 교체했다. typed 컬럼(step run/run/generation)은 첫 요청 것으로 남고 context 는
//   두 번째 task 것으로 덮여 한 행이 두 task 의 id 를 함께 싣게 됐다.
//   계약(수정안): 대기 행은 새 요청이 step run id 를 안 가지거나, step run id 와 execution
//   generation 이 대기 행 typed 컬럼과 정확히 같을 때만 흡수한다. 그 외에는 별도 행으로
//   삽입되고 각 행은 하나 task 의 id 만 컬럼·context 에 가진다. 병합 자체는 실행 경로와
//   같은 함수(mergeCoalescedContextSnapshot → refreshStepInputManifest →
//   mergeCoalescedPayloadSnapshot) 같은 순서로 하고 attempt proof 는 첫 입장을 유지한다.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, companies, createDb, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat.js";
import { queuePausedAgentWakeupRequest } from "../services/quality/heartbeat-admission.js";

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: vi.fn() }),
  runningProcesses: new Map(),
}));

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("s1-20-paused-merge-");
  db = createDb(embedded.connectionString);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
}, 60_000);

/** paused agent + issue + 두 task 의 workflow run/step run(이슈가 중간에 새 step run 에 묶인 상황). */
async function seedTwoTasks() {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S1-20 Co", issuePrefix: companyId.slice(0, 8) });
  await db.insert(agents).values({ id: agentId, companyId, name: "S1-20 Agent", status: "paused", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: "/tmp" }, runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
  await db.insert(missions).values({ id: missionId, companyId, title: "S1-20 mission", ownerAgentId: agentId, status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, assigneeAgentId: agentId,
    title: "S1-20 issue", status: "todo" });
  const task = async (label: string, generation: number) => {
    const workflowId = randomUUID(), runId = randomUUID(), stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: `s1-20-wf-${label}`, stepsJson: [] });
    await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: "test" });
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: `step-${label}`,
      issueId, status: "pending", executionGeneration: generation });
    return { runId, stepRunId, generation };
  };
  const first = await task("s1", 1), second = await task("s2", 2);
  return { companyId, agentId, missionId, issueId, first, second };
}

type Seed = Awaited<ReturnType<typeof seedTwoTasks>>;

const recordEvent = vi.fn(async () => {});

function pausedWakeRequest(seed: Seed, task: { runId: string; stepRunId: string; generation: number }, commentId: string) {
  return {
    companyId: seed.companyId, agentId: seed.agentId, source: "assignment" as const,
    triggerDetail: "system", reason: "workflow_step_runnable", payload: { issueId: seed.issueId, missionId: seed.missionId },
    typedQueueColumns: { requestKind: "workflow_step" as const, issueId: seed.issueId, missionId: seed.missionId,
      workflowRunId: task.runId, workflowStepRunId: task.stepRunId, workflowExecutionGeneration: task.generation },
    requestedByActorType: "system" as const, requestedByActorId: "s1-20-test", idempotencyKey: null,
    missionIdForWake: seed.missionId, contextSnapshot: { issueId: seed.issueId, missionId: seed.missionId,
      workflowRunId: task.runId, workflowStepRunId: task.stepRunId, workflowExecutionGeneration: task.generation,
      commentId }, contextSnapshotKey: DEFERRED_WAKE_CONTEXT_KEY, recordEvent,
  };
}

async function queuedWakes(agentId: string) {
  return db.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.agentId, agentId),
    eq(agentWakeupRequests.status, "queued"),
  )).orderBy(agentWakeupRequests.requestedAt);
}

const wakeContext = (row: typeof agentWakeupRequests.$inferSelect) =>
  (row.payload ?? {})[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>;

describe("S1-20 paused wake merge identity (real DB)", () => {
  it("A: a second task's wake becomes its own row; each row keeps one task's ids in columns and context", async () => {
    const seed = await seedTwoTasks();
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.first, "comment-1"));
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.second, "comment-2"));

    const rows = await queuedWakes(seed.agentId);
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first).toMatchObject({ workflowRunId: seed.first.runId, workflowStepRunId: seed.first.stepRunId,
      workflowExecutionGeneration: 1, issueId: seed.issueId, missionId: seed.missionId, coalescedCount: 0 });
    expect(wakeContext(first)).toMatchObject({ workflowRunId: seed.first.runId,
      workflowStepRunId: seed.first.stepRunId, workflowExecutionGeneration: 1, commentId: "comment-1" });
    expect(second).toMatchObject({ workflowRunId: seed.second.runId, workflowStepRunId: seed.second.stepRunId,
      workflowExecutionGeneration: 2, issueId: seed.issueId, missionId: seed.missionId, coalescedCount: 0 });
    expect(wakeContext(second)).toMatchObject({ workflowRunId: seed.second.runId,
      workflowStepRunId: seed.second.stepRunId, workflowExecutionGeneration: 2, commentId: "comment-2" });
    expect(recordEvent).toHaveBeenCalledTimes(2);
  }, 60_000);

  it("A2: same step run with a new generation is a separate row", async () => {
    const seed = await seedTwoTasks();
    // 같은 step run 이 재실행(generation 2)으로 재바인딩된 상황을 만든다.
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.first, "comment-1"));
    await db.update(workflowStepRuns).set({ executionGeneration: 2 })
      .where(eq(workflowStepRuns.id, seed.first.stepRunId));
    const regenTask = { runId: seed.first.runId, stepRunId: seed.first.stepRunId, generation: 2 };
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, regenTask, "comment-2"));

    const rows = await queuedWakes(seed.agentId);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.workflowExecutionGeneration)).toEqual([1, 2]);
    expect(rows.every((row) => row.workflowStepRunId === seed.first.stepRunId)).toBe(true);
  }, 60_000);

  it("A3: a later row of the matching task is absorbed even when an older other-task row waits first", async () => {
    const seed = await seedTwoTasks();
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.first, "comment-1"));
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.second, "comment-2"));
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.second, "comment-3"));

    const rows = await queuedWakes(seed.agentId);
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first).toMatchObject({ workflowStepRunId: seed.first.stepRunId, coalescedCount: 0 });
    expect(second).toMatchObject({ workflowStepRunId: seed.second.stepRunId, coalescedCount: 1 });
    // 같은 task 병합은 실행 경로 규칙: 최신 free content(commentId)가 이긴다.
    expect(wakeContext(second).commentId).toBe("comment-3");
    expect(wakeContext(second).workflowStepRunId).toBe(seed.second.stepRunId);
  }, 60_000);

  it("A4: a waiting row without a step run does not absorb a wake that carries one", async () => {
    const seed = await seedTwoTasks();
    await queuePausedAgentWakeupRequest(db, {
      ...pausedWakeRequest(seed, seed.first, "comment-1"),
      typedQueueColumns: { requestKind: "workflow_step", issueId: seed.issueId, missionId: seed.missionId,
        workflowRunId: null, workflowStepRunId: null },
      contextSnapshot: { issueId: seed.issueId, missionId: seed.missionId, commentId: "comment-1" },
    });
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.second, "comment-2"));

    const rows = await queuedWakes(seed.agentId);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ workflowStepRunId: null, workflowExecutionGeneration: null, coalescedCount: 0 });
    expect(rows[1]).toMatchObject({ workflowStepRunId: seed.second.stepRunId, workflowExecutionGeneration: 2 });
  }, 60_000);

  it("D: a wake without a step run id merges into a waiting row that has one and keeps its identity", async () => {
    const seed = await seedTwoTasks();
    await queuePausedAgentWakeupRequest(db, pausedWakeRequest(seed, seed.first, "comment-1"));
    await queuePausedAgentWakeupRequest(db, {
      ...pausedWakeRequest(seed, seed.second, "comment-2"),
      typedQueueColumns: { requestKind: "workflow_step", issueId: seed.issueId, missionId: seed.missionId,
        workflowRunId: null, workflowStepRunId: null },
      contextSnapshot: { issueId: seed.issueId, missionId: seed.missionId, commentId: "comment-2" },
    });

    const rows = await queuedWakes(seed.agentId);
    expect(rows).toHaveLength(1);
    const [waiting] = rows;
    expect(waiting).toMatchObject({ workflowRunId: seed.first.runId, workflowStepRunId: seed.first.stepRunId,
      workflowExecutionGeneration: 1, coalescedCount: 1 });
    // identity 키는 대기 행 것, 최신 free content 는 incoming 것(실행 경로와 같은 규칙).
    expect(wakeContext(waiting)).toMatchObject({ workflowRunId: seed.first.runId,
      workflowStepRunId: seed.first.stepRunId, workflowExecutionGeneration: 1, commentId: "comment-2" });
    expect(wakeContext(waiting).commentId).toBe("comment-2");
  }, 60_000);
});
