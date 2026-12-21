// [목적] STALE-BACKSTOP-BUSY-GUARD-1 계약: stale_native_run backstop 은 큐 대기(queued heartbeat)나
//   담당 에이전트가 다른 미션에서 fresh running 중인 capacity 대기를 정체로 보지 않는다.
//   대신 담당 에이전트가 유휴이거나 그 running heartbeat 자체가 15분 넘게 갱신되지 않았으면
//   기존처럼 카드를 낸다(fail-open 금지). 실제 PostgreSQL 로 검증한다.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureStaleNativeRunBackstop } from "../services/missions/mission-stale-native-run-backstop.js";
import { OWNER_DEAD_TARGET_ESCALATION_EVENT } from "../services/missions/mission-owner-dead-target-loop.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const NOW = new Date("2026-12-21T12:00:00.000Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

type World = {
  companyId: string; ownerAgentId: string; workerAgentId: string; missionId: string;
  oversightId: string; runId: string; stepRunId: string; stepIssueId: string | null;
};

describeDb("STALE-BACKSTOP-BUSY-GUARD-1 stale_native_run liveness guards", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("stale-backstop-liveness-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  // Seeds a 2h-old running native workflow run whose only step is pending. The step issue (when
  // present) is `blocked`, so the shared liveStepRunClause issue-status branch does not apply.
  async function seedWorld(name: string, opts: { withStepIssue: boolean }): Promise<World> {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const workerAgentId = randomUUID();
    const missionId = randomUUID();
    const oversightId = randomUUID();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const stepRunId = randomUUID();
    const stepIssueId = opts.withStepIssue ? randomUUID() : null;
    await db.insert(companies).values({ id: companyId, name, issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
    await db.insert(agents).values([
      { id: ownerAgentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "devin_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: workerAgentId, companyId, name: "Worker", role: "writer", status: "active", adapterType: "devin_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
    await db.insert(issues).values([
      { id: oversightId, companyId, missionId, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_oversight", status: "in_progress", title: "[OVERSIGHT] mission" },
      ...(stepIssueId ? [{ id: stepIssueId, companyId, missionId, assigneeAgentId: workerAgentId, originKind: "workflow_execution", status: "blocked", title: "Step 1" }] : []),
    ]);
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: `${name} workflow`, stepsJson: [{ id: "step-1", name: "Step 1", dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: runId, workflowId, companyId, missionId, status: "running", triggeredBy: "test", startedAt: minutesAgo(120), createdAt: minutesAgo(120),
    });
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: runId, stepId: "step-1", status: "pending", issueId: stepIssueId });
    // An owner turn after the stale point satisfies the pre-backstop owner gate, so a card is
    // emitted unless the busy/queued guard suppresses the backstop first.
    await db.insert(heartbeatRuns).values({
      companyId, agentId: ownerAgentId, issueId: oversightId, status: "succeeded",
      startedAt: minutesAgo(6), finishedAt: minutesAgo(5), updatedAt: minutesAgo(5),
      contextSnapshot: { missionId, issueId: oversightId },
    });
    return { companyId, ownerAgentId, workerAgentId, missionId, oversightId, runId, stepRunId, stepIssueId };
  }

  // Worker runs a job for a different mission in the same company (maxConcurrentRuns = 1 slot).
  async function seedWorkerRunningOnOtherMission(w: World, updatedMinutesAgo: number) {
    const otherMissionId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(missions).values({ id: otherMissionId, companyId: w.companyId, ownerAgentId: w.ownerAgentId, title: "Other mission", status: "active" });
    await db.insert(issues).values({
      id: otherIssueId, companyId: w.companyId, missionId: otherMissionId, assigneeAgentId: w.workerAgentId,
      originKind: "workflow_execution", status: "in_progress", title: "Other mission step",
    });
    await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.workerAgentId, issueId: otherIssueId, status: "running",
      startedAt: minutesAgo(25), updatedAt: minutesAgo(updatedMinutesAgo), createdAt: minutesAgo(25),
      contextSnapshot: { missionId: otherMissionId, issueId: otherIssueId },
    });
  }

  const runBackstop = (w: World) => ensureStaleNativeRunBackstop(db, {
    companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
    ownerActionIssue: { id: w.oversightId, status: "in_progress", title: "[OVERSIGHT] mission", identifier: null },
    runId: w.runId, runStatus: "running", staleAfterMinutes: 30, lastObservedAt: minutesAgo(120), now: NOW,
    stepRows: [{ stepRun: { workflowRunId: w.runId, stepId: "step-1", status: "pending" } }],
  });
  const staleCards = (companyId: string) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  const escalationEvents = (companyId: string) => db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, OWNER_DEAD_TARGET_ESCALATION_EVENT),
  ));
  async function expectCardCount(w: World, count: number) {
    expect(await staleCards(w.companyId)).toHaveLength(count);
    expect(await escalationEvents(w.companyId)).toHaveLength(count);
  }

  it("(a) suppresses the card while a heartbeat linked only by workflowStepRunId is queued for >30m", async () => {
    const w = await seedWorld("Case A queued step run", { withStepIssue: false });
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId: w.companyId, agentId: w.workerAgentId, workflowStepRunId: w.stepRunId, status: "queued",
      createdAt: minutesAgo(45), updatedAt: minutesAgo(45), contextSnapshot: { missionId: w.missionId },
    }).returning({ id: heartbeatRuns.id });
    heartbeatMock.wakeup.mockClear();
    await runBackstop(w);
    await expectCardCount(w, 0);
    expect(heartbeatMock.wakeup).not.toHaveBeenCalled();

    // Control: once the queued run is no longer in flight, the same stale run escalates.
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: minutesAgo(45), updatedAt: minutesAgo(45) })
      .where(eq(heartbeatRuns.id, queued!.id));
    await runBackstop(w);
    await expectCardCount(w, 1);
  });

  it("(b) suppresses the card while the step assignee has a fresh running heartbeat on another mission", async () => {
    const w = await seedWorld("Case B assignee busy", { withStepIssue: true });
    await seedWorkerRunningOnOtherMission(w, 2);
    heartbeatMock.wakeup.mockClear();
    await runBackstop(w);
    await expectCardCount(w, 0);
    expect(heartbeatMock.wakeup).not.toHaveBeenCalled();
  });

  it("(c) still emits the card when the assignee's other-mission running heartbeat is stale (>15m)", async () => {
    const w = await seedWorld("Case C assignee stale run", { withStepIssue: true });
    await seedWorkerRunningOnOtherMission(w, 20);
    await runBackstop(w);
    await expectCardCount(w, 1);
  });

  it("(d) still emits the card for a truly stalled run with an idle assignee and no in-flight heartbeat", async () => {
    const w = await seedWorld("Case D true stall", { withStepIssue: true });
    await runBackstop(w);
    await expectCardCount(w, 1);
    const [event] = await escalationEvents(w.companyId);
    expect(event!.missionId).toBe(w.missionId);
  });
});
