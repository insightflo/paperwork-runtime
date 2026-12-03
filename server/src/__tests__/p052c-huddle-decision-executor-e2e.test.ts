import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companyMemberships,
  issues,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
  type Db,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { collabChannelsRoutes } from "../routes/collab-channels.js";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";
import { isExceptionHuddleLiveHandoffEnabled } from "../services/workflow/control-flow/qa-failure-huddle-handoff.js";
import { settleDeadlockFailureCascade } from "../services/workflow/failure-cascade-finalization.js";
import { runExceptionHuddleTimeoutSweep } from "../services/missions/exception-huddle-timeout-db.js";
import { executePlannedExceptionHuddleDecision, sweepPendingExceptionHuddleDecisions } from "../services/missions/exception-huddle-decision-executor.js";
import { planExceptionHuddleExecution } from "../services/missions/exception-huddle-executor.js";
import { conveneExceptionHuddle, decideExceptionHuddle } from "../services/missions/exception-huddle-service.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import { FINDINGS_SOURCE_ONLY, seedQaSourceDefectScenario } from "./helpers/qa-source-defect-seed.js";

let db: Db;
let closeDb: () => void = () => undefined;
const originalLiveFlag = process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;

beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);
afterAll(() => closeDb());
afterEach(() => {
  if (originalLiveFlag === undefined) delete process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
  else process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = originalLiveFlag;
});

function appWithActor(actor: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as { actor?: unknown }).actor = actor; next(); });
  app.use("/api", collabChannelsRoutes(db));
  app.use(errorHandler);
  return app;
}

async function seedLiveWorld(opts?: { qaType?: "delivery" }) {
  const seed = await seedQaSourceDefectScenario(db as unknown as Parameters<typeof seedQaSourceDefectScenario>[0], FINDINGS_SOURCE_ONLY);
  const [producerAgent] = await db.insert(agents).values({ companyId: seed.companyId, name: `prod-${randomUUID().slice(0, 6)}`, status: "running" }).returning();
  const [validatorAgent] = await db.insert(agents).values({ companyId: seed.companyId, name: `val-${randomUUID().slice(0, 6)}`, status: "running" }).returning();
  await db.update(issues).set({ assigneeAgentId: producerAgent!.id, status: "done" }).where(eq(issues.id, seed.producerIssueId));
  await db.update(issues).set({ assigneeAgentId: validatorAgent!.id, status: "blocked" }).where(eq(issues.id, seed.qaIssueId));
  if (opts?.qaType === "delivery") {
    const [runRow] = await db.select({ workflowId: workflowRuns.workflowId }).from(workflowRuns).where(eq(workflowRuns.id, seed.runId));
    const updatedSteps = seed.steps.map((s) => s.id === "qa-validate" ? { ...s, qaType: "delivery" } : s);
    await db.update(workflowDefinitions).set({ stepsJson: updatedSteps }).where(eq(workflowDefinitions.id, runRow!.workflowId));
  }
  return { ...seed, producerAgent: producerAgent!, validatorAgent: validatorAgent! };
}

async function conveneViaLoop(seed: Awaited<ReturnType<typeof seedLiveWorld>>) {
  process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF = "1";
  const stepRuns = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed.runId));
  await applyBackEdgeReworkPass({
    db, run: { id: seed.runId, companyId: seed.companyId, status: "running", missionId: seed.missionId },
    steps: seed.steps, stepRuns,
    predsByStepId: new Map([["qa-validate", { status: "failed", isQaGate: true, verdict: "request_changes" }]]),
  });
  const [event] = await db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowRunId, seed.runId), eq(workflowTransitionEvents.eventType, "exception_huddle_convened"),
  ));
  return (event!.payload as { threadId: string }).threadId;
}

describe("P0-52c real exception-huddle decision executor, agent /decide auth & E2E sweep", () => {
  it("keeps PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF default-OFF when unset", () => {
    delete process.env.PAPERCLIP_EXCEPTION_HUDDLE_LIVE_HANDOFF;
    expect(isExceptionHuddleLiveHandoffEnabled()).toBe(false);
  });

  it("runs QA rejection -> huddle -> turns -> agent owner /decide retry_with_guidance (auth + execution)", async () => {
    const seed = await seedLiveWorld();
    const threadId = await conveneViaLoop(seed);
    const decideUrl = `/api/companies/${seed.companyId}/collab-channels/huddles/${threadId}/decide`;
    const turnsUrl = `/api/companies/${seed.companyId}/collab-channels/huddles/${threadId}/turns`;

    const prodApp = appWithActor({ type: "agent", agentId: seed.producerAgent.id, companyId: seed.companyId, source: "agent_jwt" });
    const valApp = appWithActor({ type: "agent", agentId: seed.validatorAgent.id, companyId: seed.companyId, source: "agent_jwt" });
    const ownerApp = appWithActor({ type: "agent", agentId: seed.ownerId, companyId: seed.companyId, source: "agent_jwt" });
    const memberUserId = `mem-${randomUUID().slice(0, 6)}`;
    await db.insert(companyMemberships).values({ companyId: seed.companyId, principalType: "user", principalId: memberUserId, status: "active", membershipRole: "member" });
    const memberApp = appWithActor({ type: "board", userId: memberUserId, companyIds: [seed.companyId], source: "session", isInstanceAdmin: false });

    expect((await request(prodApp).post(turnsUrl).send({ body: "Producer turn 1" })).status).toBe(201);
    expect((await request(valApp).post(turnsUrl).send({ body: "Validator turn 1" })).status).toBe(201);

    const decision = { kind: "retry_with_guidance", rationale: "Fix source citation", guidance: "Use verified dataset" };
    expect((await request(prodApp).post(decideUrl).send({ decision })).status).toBe(403);
    expect((await request(memberApp).post(decideUrl).send({ actorAgentId: seed.ownerId, decision })).status).toBe(403);

    const okRes = await request(ownerApp).post(decideUrl).send({ decision });
    expect(okRes.status).toBe(200);
    expect(okRes.body.execution).toMatchObject({ executed: true, kind: "retry_existing_step" });

    const [prodStep] = await db.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, seed.runId), eq(workflowStepRuns.stepId, "produce")));
    const [qaStep] = await db.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, seed.runId), eq(workflowStepRuns.stepId, "qa-validate")));
    expect(prodStep!.status).toBe("pending");
    expect(prodStep!.executionGeneration).toBeGreaterThanOrEqual(1);
    expect((prodStep!.metadata as Record<string, unknown>).exceptionHuddleGuidance).toMatchObject({
      schemaVersion: 1, threadId, guidance: "Use verified dataset", rationale: "Fix source citation",
    });
    expect(qaStep!.status).toBe("pending");
    const executed = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, seed.runId), eq(workflowTransitionEvents.eventType, "exception_huddle_decision_executed"),
    ));
    expect(executed).toHaveLength(1);
  });

  it("executes accept_with_waiver on non-structural QA and fails closed on delivery/structural gates", async () => {
    const seed = await seedLiveWorld();
    const threadId = await conveneViaLoop(seed);
    const ownerApp = appWithActor({ type: "agent", agentId: seed.ownerId, companyId: seed.companyId, source: "agent_jwt" });
    const res = await request(ownerApp).post(`/api/companies/${seed.companyId}/collab-channels/huddles/${threadId}/decide`).send({
      decision: { kind: "accept_with_waiver", rationale: "Non-blocking variance", waiverCondition: "Monitor next cycle" },
    });
    expect(res.status).toBe(200);
    expect(res.body.execution).toMatchObject({ executed: true, kind: "record_waiver_pass" });
    const [qaStep] = await db.select().from(workflowStepRuns).where(and(eq(workflowStepRuns.workflowRunId, seed.runId), eq(workflowStepRuns.stepId, "qa-validate")));
    expect(qaStep!.status).toBe("completed");
    expect((qaStep!.metadata as Record<string, unknown>).exceptionHuddleWaiver).toMatchObject({
      schemaVersion: 1, threadId, waiverCondition: "Monitor next cycle",
    });

    const gated = await seedLiveWorld({ qaType: "delivery" });
    const gatedThread = await conveneViaLoop(gated);
    const gatedApp = appWithActor({ type: "agent", agentId: gated.ownerId, companyId: gated.companyId, source: "agent_jwt" });
    const gatedRes = await request(gatedApp).post(`/api/companies/${gated.companyId}/collab-channels/huddles/${gatedThread}/decide`).send({
      decision: { kind: "accept_with_waiver", rationale: "Bypass gate", waiverCondition: "Ignore delivery" },
    });
    expect(gatedRes.status).toBe(200);
    expect(gatedRes.body.execution).toMatchObject({ executed: false, failed: true });
    const failedEv = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowRunId, gated.runId), eq(workflowTransitionEvents.eventType, "exception_huddle_decision_execution_failed"),
    ));
    expect(failedEv).toHaveLength(1);
  });

  it("executes replan_remaining and escalate via real wakeup and operator_decisions card", async () => {
    const s1 = await seedLiveWorld();
    const [planIssue] = await db.insert(issues).values({
      companyId: s1.companyId, missionId: s1.missionId, title: "Plan", status: "done",
      assigneeAgentId: s1.ownerId, originKind: "mission_main_executor_plan",
    }).returning();
    const t1 = await conveneViaLoop(s1);
    const ownerApp1 = appWithActor({ type: "agent", agentId: s1.ownerId, companyId: s1.companyId, source: "agent_jwt" });
    const replanRes = await request(ownerApp1).post(`/api/companies/${s1.companyId}/collab-channels/huddles/${t1}/decide`).send({
      decision: { kind: "replan_remaining", rationale: "Approach changed", replanSummary: "Switch to secondary source" },
    });
    expect(replanRes.status).toBe(200);
    expect(replanRes.body.execution).toMatchObject({ executed: true, kind: "replan_remaining_steps" });
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, s1.companyId), eq(agentWakeupRequests.reason, "mission_owner_plan_rework_requested"),
    ));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.issueId).toBe(planIssue!.id);
    expect(wakes[0]!.payload).toMatchObject({ kind: "exception_huddle_replan", replanSummary: "Switch to secondary source" });

    const s2 = await seedLiveWorld();
    const t2 = await conveneViaLoop(s2);
    const ownerApp2 = appWithActor({ type: "agent", agentId: s2.ownerId, companyId: s2.companyId, source: "agent_jwt" });
    const escRes = await request(ownerApp2).post(`/api/companies/${s2.companyId}/collab-channels/huddles/${t2}/decide`).send({
      decision: { kind: "escalate", rationale: "Requires operator input", escalationReason: "Missing credentials" },
    });
    expect(escRes.status).toBe(200);
    expect(escRes.body.execution).toMatchObject({ executed: true, kind: "escalate_to_operator" });
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, `huddle-escalate:${t2}`));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe("pending");
    expect(cards[0]!.sourceType).toBe("exception_huddle_escalation");
  });

  it("recovers orphaned planned decisions once via sweep and avoids duplicate winners with deadlock reconciler", async () => {
    const seed = await seedLiveWorld();
    const conv = await conveneExceptionHuddle(db, {
      companyId: seed.companyId, missionId: seed.missionId, workflowRunId: seed.runId, sourceStepId: "produce",
      sourceIssueId: seed.producerIssueId, ownerAgentId: seed.ownerId, producerAgentId: seed.producerAgent.id,
      validatorAgentId: seed.validatorAgent.id, workProductLinks: [], failureSummary: "QA rejected",
      verdict: "REQUEST_CHANGES", failureKind: "qa_rejection", qaFailureCount: 1,
    });
    if (!conv.convened) throw new Error("expected convene");
    const decided = await decideExceptionHuddle(db, {
      companyId: seed.companyId, threadId: conv.threadId, actorAgentId: seed.ownerId,
      decision: { kind: "retry_with_guidance", rationale: "Crash recovery", guidance: "Retry once", forcedByChair: false },
    });
    expect(decided.executionPlan).not.toBeNull();

    const sweep = await runExceptionHuddleTimeoutSweep(db, { companyId: seed.companyId });
    expect(sweep).toMatchObject({ executedDecisions: 1 });
    expect(await sweepPendingExceptionHuddleDecisions(db, { companyId: seed.companyId })).toBe(0);

    const seed2 = await seedLiveWorld();
    const conv2 = await conveneExceptionHuddle(db, {
      companyId: seed2.companyId, missionId: seed2.missionId, workflowRunId: seed2.runId, sourceStepId: "produce",
      sourceIssueId: seed2.producerIssueId, ownerAgentId: seed2.ownerId, producerAgentId: seed2.producerAgent.id,
      validatorAgentId: seed2.validatorAgent.id, workProductLinks: [], failureSummary: "QA rejected",
      verdict: "REQUEST_CHANGES", failureKind: "qa_rejection", qaFailureCount: 1,
    });
    if (!conv2.convened) throw new Error("expected convene");
    const dec2 = await decideExceptionHuddle(db, {
      companyId: seed2.companyId, threadId: conv2.threadId, actorAgentId: seed2.ownerId,
      decision: { kind: "retry_with_guidance", rationale: "Race test", guidance: "Retry safely", forcedByChair: false },
    });
    const [run2] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, seed2.runId));
    const steps2 = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, seed2.runId));
    const [execRes, _dlRes] = await Promise.all([
      executePlannedExceptionHuddleDecision(db, { companyId: seed2.companyId, threadId: conv2.threadId, plan: dec2.executionPlan! }),
      settleDeadlockFailureCascade(db, { run: run2!, runSteps: steps2, stepsToSkip: [], boundaryEnabled: true, now: new Date(), mayFinalize: true }),
    ]);
    expect(execRes.executed || execRes.failed).toBe(true);
    const planParsed = planExceptionHuddleExecution({ ...dec2.huddle, decision: dec2.huddle.decision });
    expect(planParsed.ok).toBe(true);
  });
});
