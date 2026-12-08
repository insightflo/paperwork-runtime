import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import { hasActiveMissionOwnerExecution } from "../services/missions/dead-target-owner-liveness.js";
import { createRunActiveMissionOwnerSupervision } from "../services/missions/supervision-active.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = Awaited<ReturnType<typeof seedWorld>>;

async function seedWorld(db: ReturnType<typeof createDb>, name: string) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  const oversightIssueId = randomUUID();
  const ownerActionIssueId = randomUUID();
  const sourceIssueId = randomUUID();
  const workflowId = randomUUID();
  const workflowRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name, issuePrefix: randomUUID().slice(0, 6).toUpperCase() });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Owner", status: "active" },
    { id: workerAgentId, companyId, name: "Worker", status: "active" },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: `${name} workflow`, stepsJson: [{ id: "step-1", name: "Step 1", dependencies: [] }] });
  await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, missionId, status: "cancelled", triggeredBy: "test" });
  await db.insert(issues).values([
    { id: oversightIssueId, companyId, missionId, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_oversight", status: "in_progress", title: "[OVERSIGHT] mission" },
    { id: sourceIssueId, companyId, missionId, assigneeAgentId: workerAgentId, originKind: "workflow_execution", originRunId: workflowRunId, status: "done", title: "Terminal source" },
    { id: ownerActionIssueId, companyId, missionId, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceIssueId, status: "blocked", title: "Owner unblock" },
  ]);
  await db.insert(workflowStepRuns).values({ workflowRunId, stepId: "step-1", status: "skipped", issueId: sourceIssueId });
  const input = {
    companyId,
    missionId,
    ownerAgentId,
    loopKey: "retry_source_issue",
    anchors: [{ id: ownerActionIssueId, status: "blocked", title: "Owner unblock", identifier: null }],
    ownerActionIssueId,
    sourceIssueId,
    reason: "dead target",
    evidence: "source_terminal",
  };
  return { companyId, ownerAgentId, workerAgentId, missionId, oversightIssueId, ownerActionIssueId, sourceIssueId, input };
}

async function insertOwnerRun(db: ReturnType<typeof createDb>, world: World, status: "queued" | "running") {
  const [run] = await db.insert(heartbeatRuns).values({
    companyId: world.companyId,
    agentId: world.ownerAgentId,
    issueId: world.ownerActionIssueId,
    status,
    startedAt: status === "running" ? new Date() : null,
    contextSnapshot: { issueId: world.ownerActionIssueId, missionId: world.missionId },
  }).returning({ id: heartbeatRuns.id });
  return run!.id;
}

function ownerExecutionProbe(world: World, anchorIssueIds: readonly string[]) {
  return { companyId: world.companyId, missionId: world.missionId, ownerAgentId: world.ownerAgentId, anchorIssueIds };
}

async function escalationRows(db: ReturnType<typeof createDb>, companyId: string) {
  return db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
  ));
}

describeDb("dead-target active owner preemption guard", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("dead-target-active-owner-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  it("defers escalation while the mission owner heartbeat is running on the owner-action issue", async () => {
    const world = await seedWorld(db, "Active Owner");
    await insertOwnerRun(db, world, "running");

    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: false, reason: "owner-run-active" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(0);
    expect(await escalationRows(db, world.companyId)).toHaveLength(0);
  });

  it.each(["succeeded", "failed"] as const)("creates the escalation after the owner heartbeat reaches %s", async (terminalStatus) => {
    const world = await seedWorld(db, `Terminal Owner ${terminalStatus}`);
    const runId = await insertOwnerRun(db, world, "running");
    await db.update(heartbeatRuns).set({ status: terminalStatus, finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));

    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(1);
  });

  it("defers escalation while a live owner wakeup is waiting before the heartbeat row exists", async () => {
    const world = await seedWorld(db, "Queued Owner Wake");
    await db.insert(agentWakeupRequests).values({
      companyId: world.companyId,
      agentId: world.ownerAgentId,
      source: "test",
      status: "queued",
      issueId: world.ownerActionIssueId,
      missionId: world.missionId,
    });

    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: false, reason: "owner-run-active" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(0);
  });

  it("does not let a stale zombie owner heartbeat deadlock escalation", async () => {
    const world = await seedWorld(db, "Zombie Owner");
    const runId = await insertOwnerRun(db, world, "running");
    await db.update(heartbeatRuns).set({ updatedAt: new Date(Date.now() - 16 * 60_000) }).where(eq(heartbeatRuns.id, runId));

    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(1);
  });

  it("does not suppress escalation for an active heartbeat owned by a different worker agent", async () => {
    const world = await seedWorld(db, "Non Owner Active");
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId,
      agentId: world.workerAgentId,
      issueId: world.ownerActionIssueId,
      status: "running",
      startedAt: new Date(),
      contextSnapshot: { issueId: world.ownerActionIssueId, missionId: world.missionId },
    });

    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(1);
  });

  it("creates escalation after a coalesced owner wakeup and its merged run are terminal", async () => {
    const world = await seedWorld(db, "Terminal Coalesced");
    const runId = await insertOwnerRun(db, world, "running");
    await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    await db.insert(agentWakeupRequests).values({
      companyId: world.companyId, agentId: world.ownerAgentId, source: "test", status: "coalesced",
      issueId: world.ownerActionIssueId, missionId: world.missionId, runId, finishedAt: new Date(),
    });

    await expect(hasActiveMissionOwnerExecution(db, ownerExecutionProbe(world, [world.ownerActionIssueId, world.sourceIssueId])))
      .resolves.toEqual({ active: false });
    await expect(ensureDeadTargetHumanEscalation(db, world.input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(1);
  });

  it("isolates owner liveness when an anchor source issue belongs to another mission", async () => {
    const world = await seedWorld(db, "Cross Mission");
    const foreignMissionId = randomUUID();
    const foreignIssueId = randomUUID();
    await db.insert(missions).values({
      id: foreignMissionId, companyId: world.companyId, ownerAgentId: world.ownerAgentId, title: "Foreign mission", status: "active",
    });
    await db.insert(issues).values({
      id: foreignIssueId, companyId: world.companyId, missionId: foreignMissionId, assigneeAgentId: world.ownerAgentId,
      originKind: "mission_main_executor_unblock", status: "in_progress", title: "Foreign owner action",
    });
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId, agentId: world.ownerAgentId, issueId: foreignIssueId, status: "running",
      startedAt: new Date(), contextSnapshot: { issueId: foreignIssueId, missionId: foreignMissionId },
    });
    const input = { ...world.input, sourceIssueId: foreignIssueId };

    await expect(hasActiveMissionOwnerExecution(db, ownerExecutionProbe(world, [world.ownerActionIssueId, foreignIssueId])))
      .resolves.toEqual({ active: false });
    await expect(ensureDeadTargetHumanEscalation(db, input)).resolves.toEqual({ ensured: true, reason: "card-created" });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, world.companyId))).toHaveLength(1);
  });

  it("forwards the supervision clock when deciding whether owner execution is still active", async () => {
    const world = await seedWorld(db, "Clock Forwarding");
    const runId = await insertOwnerRun(db, world, "running");
    const freshNow = new Date();
    await db.update(heartbeatRuns).set({ updatedAt: new Date(freshNow.getTime() - 14 * 60_000) }).where(eq(heartbeatRuns.id, runId));
    const runMainExecutorSupervision = vi.fn(async () => ({
      missionId: world.missionId, oversightIssueId: null, findings: [], recommendations: [],
      appliedActions: [], ownerActionExplanations: [], commented: false,
    }));
    const supervise = createRunActiveMissionOwnerSupervision({
      db,
      deps: {},
      ownerActions: { reconcileMissionStatusFromWorkflowRuns: vi.fn() } as never,
      runMainExecutorSupervision: runMainExecutorSupervision as never,
    });
    const input = { companyId: world.companyId, missionIds: [world.missionId], applySafeActions: false as const };

    const fresh = await supervise({ ...input, now: freshNow });
    expect(fresh.missionIds).not.toContain(world.missionId);
    expect(runMainExecutorSupervision).not.toHaveBeenCalled();

    const stale = await supervise({ ...input, now: new Date(freshNow.getTime() + 2 * 60_000) });
    expect(stale.missionIds).toContain(world.missionId);
    expect(runMainExecutorSupervision).toHaveBeenCalledTimes(1);
  });
});
