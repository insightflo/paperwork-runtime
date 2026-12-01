import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  workflowDefinitions,
  workflowRunDefinitions,
  workflowRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("owner-wake-identity-");
}, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

describeEP("owner-recovery decision POST wake identity", () => {
  let db!: ReturnType<typeof createDb>;
  beforeAll(() => { db = createDb(tempDb!.connectionString); });
  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(workflowTransitionEvents);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(workflowTerminalDecisions);
    await db.delete(workflowRunDefinitions);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function seedWorld() {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const missionId = randomUUID();
    const sourceIssueId = randomUUID();
    const ownerActionIssueId = randomUUID();
    const oversightIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Wake identity company",
      issuePrefix: `WI${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "Mission owner",
      role: "operator",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId, title: "Wake identity mission", status: "active",
    });
    await db.insert(issues).values([
      {
        id: sourceIssueId, companyId, missionId, title: "Build source", status: "blocked",
        originKind: "workflow_execution", assigneeAgentId: ownerAgentId,
      },
      {
        id: ownerActionIssueId, companyId, missionId, title: "Owner unblock", status: "in_progress",
        originKind: "mission_main_executor_unblock", originId: sourceIssueId, assigneeAgentId: ownerAgentId,
      },
      {
        id: oversightIssueId, companyId, missionId, title: "Owner oversight", status: "in_progress",
        originKind: "mission_main_executor_oversight", assigneeAgentId: ownerAgentId,
      },
    ]);
    return { companyId, ownerAgentId, missionId, sourceIssueId, ownerActionIssueId, oversightIssueId };
  }

  type World = Awaited<ReturnType<typeof seedWorld>>;
  async function bindRun(world: World, issueId: string, contextSnapshot?: Record<string, unknown>) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: world.companyId,
      agentId: world.ownerAgentId,
      issueId,
      invocationSource: "manual",
      status: "running",
      ...(contextSnapshot ? { contextSnapshot } : {}),
    });
    return runId;
  }
  async function checkout(issueId: string, runId: string) {
    await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
  }
  function app(world: World, runId: string) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: world.ownerAgentId, runId, companyId: world.companyId };
      next();
    });
    instance.use("/api", workflowAgentApiRoutes(db));
    instance.use(errorHandler);
    return instance;
  }
  const postDecision = (world: World, issueId: string, runId: string, decision: string, evidence?: string) => request(app(world, runId))
    .post(`/api/issues/${issueId}/owner-recovery/decision`)
    .send({ decision, reason: "Need a deterministic owner decision.", ...(evidence ? { evidence } : {}) });

  it("accepts an owner-action decision when the wake is bound to a source issue of the same mission", async () => {
    const world = await seedWorld();
    const runId = await bindRun(world, world.sourceIssueId);
    await checkout(world.ownerActionIssueId, runId);
    const response = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.eventId).toEqual(expect.any(String));
  });

  it("accepts an oversight decision when the wake is bound to a source issue of the same mission", async () => {
    const world = await seedWorld();
    const runId = await bindRun(world, world.sourceIssueId);
    await checkout(world.oversightIssueId, runId);
    const admission = await insertFrozenMissionRecoveryEvidence(db, { companyId: world.companyId, missionId: world.missionId });
    const response = await postDecision(world, world.oversightIssueId, runId, "request_input", admission.evidence);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.eventId).toEqual(expect.any(String));
  });

  it("still accepts an oversight decision when the wake is bound to the oversight issue itself", async () => {
    const world = await seedWorld();
    const runId = await bindRun(world, world.oversightIssueId);
    await checkout(world.oversightIssueId, runId);
    const admission = await insertFrozenMissionRecoveryEvidence(db, { companyId: world.companyId, missionId: world.missionId });
    const response = await postDecision(world, world.oversightIssueId, runId, "request_input", admission.evidence);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
  });

  it("rejects a wake bound to another mission", async () => {
    const world = await seedWorld();
    const otherMissionId = randomUUID();
    const otherIssueId = randomUUID();
    await db.insert(missions).values({
      id: otherMissionId, companyId: world.companyId, ownerAgentId: world.ownerAgentId,
      title: "Other mission", status: "active",
    });
    await db.insert(issues).values({
      id: otherIssueId, companyId: world.companyId, missionId: otherMissionId,
      title: "Other mission source", status: "blocked", originKind: "workflow_execution",
      assigneeAgentId: world.ownerAgentId,
    });
    const runId = await bindRun(world, otherIssueId);
    await checkout(world.ownerActionIssueId, runId);
    const response = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ reason: "owner_recovery_submission_identity_mismatch" });
  });

  it("rejects a wake bound to another company", async () => {
    const world = await seedWorld();
    const foreignCompanyId = randomUUID();
    const foreignAgentId = randomUUID();
    const foreignMissionId = randomUUID();
    const foreignIssueId = randomUUID();
    await db.insert(companies).values({
      id: foreignCompanyId, name: "Foreign company", issuePrefix: "FORW", requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: foreignAgentId, companyId: foreignCompanyId, name: "Foreign owner", role: "operator", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(missions).values({
      id: foreignMissionId, companyId: foreignCompanyId, ownerAgentId: foreignAgentId,
      title: "Foreign mission", status: "active",
    });
    await db.insert(issues).values({
      id: foreignIssueId, companyId: foreignCompanyId, missionId: foreignMissionId,
      title: "Foreign source", status: "blocked", originKind: "workflow_execution", assigneeAgentId: foreignAgentId,
    });
    const runId = await bindRun(world, foreignIssueId);
    await checkout(world.ownerActionIssueId, runId);
    const response = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ reason: "owner_recovery_submission_identity_mismatch" });
  });

  it("rejects forged snapshot lineage when the bound issue is outside the mission", async () => {
    const world = await seedWorld();
    const unscopedIssueId = randomUUID();
    await db.insert(issues).values({
      id: unscopedIssueId, companyId: world.companyId, missionId: null,
      title: "Unscoped issue", status: "blocked", originKind: "workflow_execution",
      assigneeAgentId: world.ownerAgentId,
    });
    const runId = await bindRun(world, unscopedIssueId, {
      issueId: unscopedIssueId,
      missionId: world.missionId,
    });
    await checkout(world.ownerActionIssueId, runId);
    const response = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ reason: "owner_recovery_submission_identity_mismatch" });
  });

  it("replays the same source-bound decision idempotently", async () => {
    const world = await seedWorld();
    const runId = await bindRun(world, world.sourceIssueId);
    await checkout(world.ownerActionIssueId, runId);
    const first = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    const replay = await postDecision(world, world.ownerActionIssueId, runId, "no_action_waiting");
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.eventId).toBe(first.body.eventId);
    expect(await db.select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.issueId, world.ownerActionIssueId))).toHaveLength(1);
  });
});
