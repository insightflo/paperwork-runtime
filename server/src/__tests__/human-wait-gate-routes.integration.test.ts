// [APPROVAL-GATE-1224] human_wait 게이트 실운영 검증 — 실제 HTTP route + board actor. 항목 라벨(a~o)은
// 브리프 인수 시험과 1:1(e/f/g/k/o guard). 규칙 8/9: 권위는 구조화된 operator_decisions 행뿐.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, issueWorkProducts,
  issues, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { executeWorkflowRun, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { buildHumanWaitRequestKey } from "../services/workflow/human-wait-card.js";
import { reconcileWorkflow } from "../services/workflow/reconciler.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const STALE = () => new Date(Date.now() - 61 * 60 * 1000);
const gate = (id: string, dependencies: string[] = []) => ({ id, name: `Gate ${id}`, type: "human_wait", dependencies });
// 사전 생성 가짜 카드용 최소 정의(직접 INSERT 라 검증 대상 아님; 게이트는 status/result 만 읽는다).
const IMPOSTOR_DEFINITION = { options: [], actions: [], selection: null,
  comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
  approvedScope: [], forbiddenScope: [] } as never;

describeDb("human_wait approval gate through the resolve route", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("human-wait-gate-routes-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb.cleanup();
  });
  afterEach(async () => {
    for (const table of [agentWakeupRequests, workflowTransitionEvents, activityLog, operatorDecisions,
      issueWorkProducts, issues, workflowStepRuns, workflowRuns, workflowDefinitions, agents, companies]) {
      await db.delete(table);
    }
  });

  function app(actor: "board" | "agent" = "board", agentId?: string) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor === "board"
        ? { type: "board", userId: "board-user", companyIds: [], source: "local_implicit", isInstanceAdmin: true }
        : { type: "agent", agentId: agentId!, companyId, runId: null };
      next();
    });
    server.use("/api", operatorDecisionRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const resolveVia = (cardId: string, selectedOptionIds: string[], actor: "board" | "agent" = "board", agentId?: string) =>
    request(app(actor, agentId)).post(`/api/operator-decisions/${cardId}/resolve`).send({ actionId: "submit", selectedOptionIds, comment: null });
  async function seedCompany(language = "en") {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "HW Gate Routes", defaultLanguage: language,
      issuePrefix: `HW${companyId.replace(/-/g, "").slice(0, 6)}` });
  }
  async function seedRun(steps: unknown[], opts: { status?: string; startedAt?: Date } = {}) {
    const [definition] = await db.insert(workflowDefinitions)
      .values({ companyId, name: "Gate flow", stepsJson: steps as never }).returning();
    const [run] = await db.insert(workflowRuns).values({ companyId, workflowId: definition.id,
      status: opts.status ?? "pending", triggeredBy: "board", runDate: "2026-12-24", startedAt: opts.startedAt ?? null }).returning();
    return run.id;
  }
  const cards = async (runId: string) => (await db.select().from(operatorDecisions)
    .where(eq(operatorDecisions.sourceType, "workflow_human_wait")))
    .filter((row) => (row.sourceContext as Record<string, unknown> | null)?.workflowRunId === runId);
  const stepStatus = async (runId: string, stepId: string) =>
    (await db.select({ status: workflowStepRuns.status }).from(workflowStepRuns)
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, stepId))))[0]!.status;
  const runStatus = async (runId: string) => (await db.select({ status: workflowRuns.status })
    .from(workflowRuns).where(eq(workflowRuns.id, runId)))[0]!.status;
  async function resolveCardDirect(cardId: string, selectedOptionIds: string[]) {
    const now = new Date();
    await db.update(operatorDecisions).set({ status: "resolved", resolvedByUserId: "test-operator", resolvedAt: now,
      updatedAt: now, result: { actionId: "submit", outcome: "submit", selectedOptionIds, comment: null } })
      .where(and(eq(operatorDecisions.id, cardId), eq(operatorDecisions.status, "pending")));
  }
  const reconcile = () => reconcileWorkflow(db, { timeoutMinutes: 60, orphanStepMaintenanceNow: new Date() });
  it("a) approval resumes the run and starts the next step", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1"), gate("gate-2", ["gate-1"])]);
    await executeWorkflowRun(db, runId);
    const [card1] = await cards(runId);
    expect(card1.status).toBe("pending");
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
    const res = await resolveVia(card1.id, ["approve"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ applied: true, decision: { status: "resolved" } });
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
    const after = await cards(runId);
    expect(after).toHaveLength(2); // the next step started and waits at its own gate
    expect(after.find((c) => c.requestKey.endsWith("gate-2:0"))?.status).toBe("pending");
    expect(await stepStatus(runId, "gate-2")).toBe("pending");
    expect(await runStatus(runId)).toBe("running");
  });
  it("b) rejection fails the waiting step and the run", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    const res = await resolveVia(card.id, ["reject"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stepStatus(runId, "gate-1")).toBe("failed");
    expect(await runStatus(runId)).toBe("failed");
  });
  it("c) a 61-minute-old waiting run survives a full reconcileWorkflow before approval", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    await db.update(workflowRuns).set({ startedAt: STALE() }).where(eq(workflowRuns.id, runId));
    await reconcile();
    expect(await runStatus(runId)).toBe("running"); // BEFORE approval — the stuck pass must not fail it
    const [card] = await cards(runId);
    const res = await resolveVia(card.id, ["approve"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
    expect(await runStatus(runId)).toBe("completed");
  });
  it("d) a resolved card with a skipped sync is resumed by one reconcileWorkflow, not failed", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    await resolveCardDirect(card.id, ["approve"]); // simulated crash: resolved, sync never ran
    await db.update(workflowRuns).set({ startedAt: STALE() }).where(eq(workflowRuns.id, runId));
    await reconcile();
    expect(await runStatus(runId)).toBe("completed");
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
  });
  it("e) guard: an agent key cannot resolve and the step stays pending", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    const res = await resolveVia(card.id, ["approve"], "agent", randomUUID());
    expect([401, 403]).toContain(res.status);
    expect((await cards(runId))[0].status).toBe("pending");
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
  });
  it("f) guard: double approve resolves once and starts the downstream once", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1"), gate("gate-2", ["gate-1"])]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    const first = await resolveVia(card.id, ["approve"]);
    const second = await resolveVia(card.id, ["approve"]);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ applied: false });
    const resolutions = await db.select({ id: activityLog.id }).from(activityLog)
      .where(and(eq(activityLog.entityId, card.id), eq(activityLog.action, "operator_decision.resolved")));
    expect(resolutions).toHaveLength(1);
    expect((await cards(runId)).filter((c) => c.requestKey.endsWith("gate-2:0"))).toHaveLength(1);
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
  });
  it("g) guard: a run stuck on an upstream step before the gate still fails", async () => {
    await seedCompany();
    const runId = await seedRun([
      { id: "prep", name: "Prep", type: "agent", dependencies: [] },
      gate("gate-1", ["prep"]),
    ], { status: "running", startedAt: STALE() });
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "prep", status: "pending" }, // stalled upstream dispatch: never started, not live
      { workflowRunId: runId, stepId: "gate-1", status: "pending" },
    ]);
    await reconcile();
    expect(await runStatus(runId)).toBe("failed");
    expect(await cards(runId)).toHaveLength(0); // gate never reached, no card, no exemption
  });
  it("h) an ended run: the sweep cancels the card and resolving it returns 409", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    await db.update(workflowRuns).set({ status: "cancelled", completedAt: new Date() })
      .where(eq(workflowRuns.id, runId));
    const swept = await operatorDecisionWriteService(db).sweepStalePendingCards(new Date());
    expect(swept.cancelled).toBeGreaterThanOrEqual(1);
    const [cancelled] = await cards(runId);
    expect(cancelled.status).toBe("cancelled");
    const res = await resolveVia(cancelled.id, ["approve"]);
    expect(res.status).toBe(409);
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
  });
  it("j) no dependency work products: the card still carries one evidence entry (ko company)", async () => {
    await seedCompany("ko");
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    const packet = card.definition.humanReview;
    expect(packet).not.toBeNull();
    expect(packet!.evidence).toHaveLength(1);
    const [company] = await db.select({ issuePrefix: companies.issuePrefix }).from(companies).where(eq(companies.id, companyId));
    expect(packet!.evidence[0].href).toBe(`/${company.issuePrefix}/workflows`);
    expect([packet!.decisionSubject, packet!.interpretation, packet!.impact.ifApproved]
      .every((text) => text.length > 0)).toBe(true);
    expect(packet!).toMatchObject({ unresolvedFacts: [], questions: [], requiredReviewer: expect.stringContaining("관리자") });
  });
  it("k) guard: an agent-requester card pre-created under the gate key is not trusted", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Impostor" });
    await db.insert(operatorDecisions).values({
      companyId, requestKey: buildHumanWaitRequestKey({ companyId, workflowRunId: runId, stepKey: "gate-1", generation: 0 }),
      requestHash: "precreated", interactionType: "single_select", title: "Impostor card",
      sourceType: "workflow_human_wait", sourceId: `${runId}:gate-1`,
      sourceContext: { missionId: null, workflowId: null, workflowRunId: runId, artifactRefs: [] },
      definition: IMPOSTOR_DEFINITION, issueId: null, requestedByAgentId: agentId, requestedByUserId: null,
      continuationMode: "none", status: "resolved",
      result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["approve"], comment: null },
      resolvedByUserId: "board-user", resolvedAt: new Date() });
    await executeWorkflowRun(db, runId);
    expect(await stepStatus(runId, "gate-1")).toBe("pending"); // does not complete or fail
    const rows = await cards(runId);
    expect(rows).toHaveLength(1); // no second engine card under the same key
    expect(rows[0].status).toBe("resolved"); // the impostor row is untouched
    expect(await runStatus(runId)).toBe("running");
  });
  it("n) sweep-cancelled card re-arms on a same-generation running return, then approval works", async () => {
    await seedCompany();
    const runId = await seedRun([
      { id: "prep", name: "Prep", type: "agent", dependencies: [] },
      gate("gate-1", ["prep"]),
    ], { status: "running", startedAt: new Date() });
    const now = new Date();
    await db.insert(workflowStepRuns).values([
      { workflowRunId: runId, stepId: "prep", status: "completed", completedAt: now, startedAt: now },
      { workflowRunId: runId, stepId: "gate-1", status: "pending" },
    ]);
    // 의존 단계 산출물: 게이트 카드 패킷의 evidence 에 함께 실린다(실행 화면 링크 + 산출물).
    const [prepIssue] = await db.insert(issues).values({ companyId, title: "Prep issue", identifier: "HWG-1",
      issueNumber: 1, status: "done" }).returning();
    await db.insert(issueWorkProducts).values({ companyId, issueId: prepIssue.id, type: "artifact",
      provider: "fixture", title: "Prep draft", url: `/issues/${prepIssue.id}`, status: "active" });
    await db.update(workflowStepRuns).set({ issueId: prepIssue.id })
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, "prep")));
    await syncWorkflowRunState(db, runId, "workflow_sync");
    expect((await cards(runId))[0].status).toBe("pending");
    const createdPacket = (await cards(runId))[0].definition.humanReview!;
    expect(createdPacket.evidence).toHaveLength(2);
    expect(createdPacket.evidence.some((entry) => entry.label === "Prep draft")).toBe(true);
    // a sibling failure ends the run; the sweep cancels the waiting card (workflowRunStatus mismatch)
    await db.update(workflowStepRuns).set({ status: "failed", completedAt: new Date() })
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, "prep")));
    await db.update(workflowRuns).set({ status: "failed", completedAt: new Date() })
      .where(eq(workflowRuns.id, runId));
    await operatorDecisionWriteService(db).sweepStalePendingCards(new Date());
    expect((await cards(runId))[0].status).toBe("cancelled");
    // r3 extension: no failed step + run still failed → a sync must pause, not fail, the waiting step
    await db.update(workflowStepRuns).set({ status: "completed", completedAt: new Date() })
      .where(and(eq(workflowStepRuns.workflowRunId, runId), eq(workflowStepRuns.stepId, "prep")));
    await syncWorkflowRunState(db, runId, "workflow_sync");
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
    expect((await cards(runId))[0].status).toBe("cancelled");
    // the run returns to running with the same generation; one reconcileWorkflow re-arms the card
    await db.update(workflowRuns).set({ status: "running", completedAt: null }).where(eq(workflowRuns.id, runId));
    await reconcile();
    expect(await stepStatus(runId, "gate-1")).toBe("pending");
    const [rearmed] = await cards(runId);
    expect(rearmed.status).toBe("pending");
    const res = await resolveVia(rearmed.id, ["approve"]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stepStatus(runId, "gate-1")).toBe("completed");
    expect(await runStatus(runId)).toBe("completed");
  });
  it("o) guard: person- and mission-cancelled cards are not re-armed (rejection stands)", async () => {
    await seedCompany();
    const runId = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId);
    const [card] = await cards(runId);
    expect((await request(app()).post(`/api/operator-decisions/${card.id}/cancel`).send({})).status).toBe(200);
    await syncWorkflowRunState(db, runId, "workflow_sync");
    expect((await cards(runId))[0].status).toBe("cancelled");
    expect(await stepStatus(runId, "gate-1")).toBe("failed");

    const runId2 = await seedRun([gate("gate-1")]);
    await executeWorkflowRun(db, runId2);
    const [card2] = await cards(runId2);
    const missionCancelTime = new Date();
    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: missionCancelTime,
      updatedAt: missionCancelTime }).where(eq(operatorDecisions.id, card2.id));
    await db.insert(activityLog).values({ companyId, actorType: "system", actorId: "mission_terminal_cleanup",
      action: "operator_decision.cancelled", entityType: "operator_decision", entityId: card2.id,
      details: { schemaVersion: 1, operatorDecisionId: card2.id, missionId: null, reason: "mission_cancelled" } });
    await syncWorkflowRunState(db, runId2, "workflow_sync");
    expect((await cards(runId2))[0].status).toBe("cancelled");
    expect(await stepStatus(runId2, "gate-1")).toBe("failed");
  });
});
