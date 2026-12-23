// [APPROVAL-GATE-1224 Stage 2] human_wait 전용 표면의 비공개 검증 — 브리프 인수 시험 l·m.
// l) stale 임계치를 넘긴 사람 대기 run 은 backstop 카드를 만들지 않는다(진짜 stale run 은 여전히 만든다).
// m) 공개 카드 생성 경로가 예약된 human-wait: 요청 키 접두어 / workflow_human_wait source type 을
//    구조화 422 로 거부한다(agent·board 모두). 규칙 8/9: 자연어 파싱 없음.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";
import {
  OWNER_DEAD_TARGET_ESCALATION_EVENT,
} from "../services/missions/mission-owner-dead-target-loop.js";
import { PRE_BACKSTOP_OWNER_WAKE_EVENT } from "../services/missions/dead-target-owner-liveness.js";
import { ensureStaleNativeRunBackstop } from "../services/missions/mission-stale-native-run-backstop.js";
import { buildHumanWaitRequestKey } from "../services/workflow/human-wait-card.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

// 공개 생성 body 용 유효 정의(humanReview 포함 — 패킷 없음 422 와 구분되게).
const VALID_DEFINITION = {
  options: [],
  actions: [
    { id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false },
    { id: "reject", label: "Reject", outcome: "reject", tone: "danger", requiresSelection: false },
  ],
  selection: null,
  comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
  approvedScope: [], forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Hold or reject this work?",
    evidence: [{ label: "Decision request", href: "/operator-decisions/fixture", location: "Decision fixture > request" }],
    interpretation: "The operator is choosing whether this fixture work should remain stopped.",
    impact: { ifApproved: "The selected action is recorded.", ifRejected: "The alternate action is recorded.", ifWrong: "The wrong work state could be retained." },
    unresolvedFacts: [], questions: ["Does the requested action match the linked work?"],
    recommendedNextStep: "Review the request and choose one action.", requiredReviewer: "Human Operator",
  },
};
const createBody = (requestKey: string, sourceType = "system") => ({
  schemaVersion: 1, requestKey, priority: "medium", interactionType: "action", title: "Hold work?",
  description: "", sourceType, sourceId: "fixture",
  sourceContext: { missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [] },
  definition: VALID_DEFINITION, issueId: null, continuationMode: "none",
});

describeDb("human_wait reserved surface (stage 2)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId!: string;
  let agentId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("human-wait-stage2-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb.cleanup();
  });
  afterEach(async () => {
    await db.delete(workflowTransitionEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(operatorDecisions);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  function app(actor: "board" | "agent") {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor === "board"
        ? { type: "board", userId: "board-user", companyIds: [], source: "local_implicit", isInstanceAdmin: true }
        : { type: "agent", agentId, companyId, runId: null };
      next();
    });
    server.use("/api", operatorDecisionRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const post = (actor: "board" | "agent", body: unknown) =>
    request(app(actor)).post(`/api/companies/${companyId}/operator-decisions`).send(body);

  async function seedWorld() {
    companyId = randomUUID();
    agentId = randomUUID();
    const missionId = randomUUID();
    const oversightId = randomUUID();
    const workflowId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "HW Stage 2", issuePrefix: `S2${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Stage 2 mission", status: "active" });
    await db.insert(issues).values({ id: oversightId, companyId, missionId, assigneeAgentId: agentId,
      originKind: "mission_main_executor_oversight", status: "in_progress", title: "[OVERSIGHT] stage 2" });
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Stage 2 flow", stepsJson: [
      { id: "prep", name: "Prep", dependencies: [] },
      { id: "gate", name: "Gate", type: "human_wait", dependencies: ["prep"] },
    ] as never });
    return { missionId, oversightId, workflowId };
  }
  async function seedWaitingRun(w: { missionId: string; workflowId: string }, withEngineCard: boolean, gateStepId = "gate") {
    const runId = randomUUID();
    const now = new Date();
    await db.insert(workflowRuns).values({ id: runId, workflowId: w.workflowId, companyId, missionId: w.missionId,
      status: "running", triggeredBy: "test", startedAt: new Date(now.getTime() - 120 * 60_000) });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "prep", status: "completed",
        startedAt: new Date(now.getTime() - 46 * 60_000), completedAt: new Date(now.getTime() - 45 * 60_000) },
      { workflowRunId: runId, stepId: gateStepId, status: "pending" },
    ]);
    if (withEngineCard) {
      await db.insert(operatorDecisions).values({
        companyId, requestKey: buildHumanWaitRequestKey({ companyId, workflowRunId: runId, stepKey: gateStepId, generation: 0 }),
        requestHash: "engine-card", interactionType: "single_select", title: "Human approval: gate",
        sourceType: "workflow_human_wait", sourceId: `${runId}:${gateStepId}`,
        sourceContext: { missionId: w.missionId, workflowId: null, workflowRunId: runId, artifactRefs: [] },
        definition: VALID_DEFINITION as never, issueId: null, requestedByAgentId: null, requestedByUserId: null,
        continuationMode: "none",
      });
    }
    return runId;
  }
  const runBackstop = (w: { missionId: string; oversightId: string }, runId: string, now: Date) =>
    ensureStaleNativeRunBackstop(db, {
      companyId, missionId: w.missionId, ownerAgentId: agentId,
      ownerActionIssue: { id: w.oversightId, status: "in_progress", title: "[OVERSIGHT] stage 2", identifier: null },
      runId, runStatus: "running", staleAfterMinutes: 30, lastObservedAt: new Date(now.getTime() - 120 * 60_000), now,
      stepRows: [{ stepRun: { workflowRunId: runId, stepId: "prep", status: "completed" } },
        { stepRun: { workflowRunId: runId, stepId: "gate", status: "pending" } }],
    });

  it("l) a run waiting on a human decision never creates a backstop card; a truly stale run still does", async () => {
    const w = await seedWorld();
    const now = new Date();
    // waiting run: gate pending + pending engine card → no backstop, no pre-wake, no escalation
    const waitingRunId = await seedWaitingRun(w, true);
    await runBackstop(w, waitingRunId, now);
    expect((await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId))).filter(
      (row) => row.requestKey !== buildHumanWaitRequestKey({ companyId, workflowRunId: waitingRunId, stepKey: "gate", generation: 0 }),
    )).toHaveLength(0);
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, PRE_BACKSTOP_OWNER_WAKE_EVENT),
    ))).toHaveLength(0);
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.companyId, companyId),
      eq(workflowTransitionEvents.eventType, OWNER_DEAD_TARGET_ESCALATION_EVENT),
    ))).toHaveLength(0);
    // truly stale run: same shape without a card → the backstop card is still created (pre-wake dance then card)
    const staleRunId = await seedWaitingRun(w, false, "gate");
    await runBackstop(w, staleRunId, now);
    await db.insert(heartbeatRuns).values({ companyId, agentId, issueId: w.oversightId, status: "succeeded",
      startedAt: new Date(now.getTime() - 44 * 60_000), finishedAt: new Date(now.getTime() - 43 * 60_000) });
    await runBackstop(w, staleRunId, now);
    const backstopCards = (await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId)))
      .filter((row) => row.requestKey !== buildHumanWaitRequestKey({ companyId, workflowRunId: waitingRunId, stepKey: "gate", generation: 0 }));
    expect(backstopCards).toHaveLength(1);
  });

  it("m) the public create path rejects the reserved human_wait prefix and source type for agents and board users", async () => {
    await seedWorld();
    const agentKey = `agent-${randomUUID().slice(0, 8)}`;
    const boardKey = `board-${randomUUID().slice(0, 8)}`;
    const cases: Array<{ label: string; body: ReturnType<typeof createBody>; actor: "board" | "agent" }> = [
      { label: "prefix/agent", body: createBody(`human-wait:${agentKey}`), actor: "agent" },
      { label: "prefix/board", body: createBody(`human-wait:${boardKey}`), actor: "board" },
      { label: "source/agent", body: createBody(`src-${agentKey}`, "workflow_human_wait"), actor: "agent" },
      { label: "source/board", body: createBody(`src-${boardKey}`, "workflow_human_wait"), actor: "board" },
    ];
    for (const testCase of cases) {
      const res = await post(testCase.actor, testCase.body);
      expect(res.status, `${testCase.label}: ${JSON.stringify(res.body)}`).toBe(422);
      expect(res.body).toMatchObject({ details: { code: expect.any(String) } });
    }
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId))).toHaveLength(0);
  });
});
