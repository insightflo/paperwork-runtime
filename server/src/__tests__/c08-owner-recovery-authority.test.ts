import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { agents, companies, createDb, heartbeatRuns, issues, missions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario, type ToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";
import { issueService } from "../services/issues.js";
import { ensureToolRecoveryCard } from "../services/missions/tool-recovery-card.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

type World = {
  companyId: string; missionId: string; agentId: string; sourceId: string; issueId: string;
  oversightId: string; childRunId: string; oversightRunId: string; evidence: string;
};

const keyed = (requestKey: string, evidence: string): MissionOwnerDecisionSubmit => ({
  decision: "request_input", reason: "Need a human decision", nextAction: "Wait for the operator",
  evidence, humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId: null },
});

describeDb("C08 owner recovery authority", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("c08-owner-authority-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  async function world(): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(), sourceId: randomUUID(),
      issueId: randomUUID(), oversightId: randomUUID(), childRunId: randomUUID(), oversightRunId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "C08 authority", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId,
      title: "C08 authority", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action", status: "in_progress",
        assigneeAgentId: w.agentId, originKind: "mission_main_executor_unblock", originId: w.sourceId },
      { id: w.oversightId, companyId: w.companyId, missionId: w.missionId, title: "Oversight", status: "todo",
        assigneeAgentId: w.agentId, originKind: "mission_main_executor_oversight" },
    ]);
    await db.insert(heartbeatRuns).values([
      { id: w.childRunId, companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, status: "running" },
      { id: w.oversightRunId, companyId: w.companyId, agentId: w.agentId, issueId: w.oversightId, status: "running" },
    ]);
    await db.update(issues).set({ checkoutRunId: w.childRunId }).where(eq(issues.id, w.issueId));
    const recovery = await insertFrozenMissionRecoveryEvidence(db, { companyId: w.companyId, missionId: w.missionId });
    return { ...w, evidence: recovery.evidence };
  }

  function app(w: World, runId: string) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId,
        isHermesOpsLiaison: false, hermesOpsMode: "advisor" };
      next();
    });
    server.use("/api", workflowAgentApiRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const url = (w: World) => `/api/issues/${w.issueId}/owner-recovery/decision`;
  const post = (w: World, runId: string, data = keyed("authority-key", w.evidence)) => request(app(w, runId)).post(url(w)).send(data);
  const get = (w: World, runId: string) => request(app(w, runId)).get(`${url(w)}/current`);

  async function anotherMissionRun(w: World) {
    const missionId = randomUUID(), oversightId = randomUUID(), runId = randomUUID();
    await db.insert(missions).values({ id: missionId, companyId: w.companyId, ownerAgentId: w.agentId,
      title: "Other mission", status: "active" });
    await db.insert(issues).values({ id: oversightId, companyId: w.companyId, missionId, title: "Other oversight",
      status: "todo", assigneeAgentId: w.agentId, originKind: "mission_main_executor_oversight" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId: w.companyId, agentId: w.agentId,
      issueId: oversightId, status: "running" });
    return runId;
  }

  async function foreignRun() {
    const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), oversightId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Foreign", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Foreign owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Foreign", status: "active" });
    await db.insert(issues).values({ id: oversightId, companyId, missionId, title: "Foreign oversight",
      status: "todo", assigneeAgentId: agentId, originKind: "mission_main_executor_oversight" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId: oversightId, status: "running" });
    return runId;
  }

  async function toolProducer(s: ToolRecoveryScenario) {
    const [mission] = await db.select().from(missions).where(eq(missions.id, s.missionId));
    const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, s.oversightIssueId));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run!.workflowId));
    const step = (definition!.stepsJson as WorkflowStep[]).find((value) => value.id === stepRun!.stepId)!;
    return () => ensureToolRecoveryCard(db, {}, { mission: mission!, oversightIssue: oversightIssue!, run: run!,
      stepRun: stepRun!, step, workflowName: definition!.name },
      async (tx, companyId, data) => (await tx.insert(issues).values({ ...data, companyId }).returning())[0]!);
  }

  it("release preserves mission-owner assignment on an unblock owner-action issue", async () => {
    const w = await world();
    const released = await issueService(db).release(w.issueId, w.agentId, w.childRunId);
    expect(released).toMatchObject({ id: w.issueId, status: "todo", assigneeAgentId: w.agentId, checkoutRunId: null });
    const [stored] = await db.select().from(issues).where(eq(issues.id, w.issueId));
    expect(stored).toMatchObject({ status: "todo", assigneeAgentId: w.agentId, checkoutRunId: null });
  });

  it("repairs only a null open tool recovery anchor and still rejects a different assignee", async () => {
    const s = await seedToolRecoveryScenario({ db, artifactExists: false });
    roots.push(s.tempRoot);
    const produce = await toolProducer(s);
    const first = await produce();
    expect(first.created).toBe(true);
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, first.issue!.id));

    const repaired = await produce();
    expect(repaired.created).toBe(false);
    expect(repaired.issue!.id).toBe(first.issue!.id);
    const [stored] = await db.select().from(issues).where(eq(issues.id, first.issue!.id));
    expect(stored.assigneeAgentId).toBe(s.ownerAgentId);
    const reused = await produce();
    expect(reused.created).toBe(false);
    expect(reused.issue!.id).toBe(first.issue!.id);
    const links = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.issueId, first.issue!.id));
    expect(links.filter((row) => row.eventType === "owner_tool_recovery_target_v1")).toHaveLength(1);

    const otherAgentId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: s.companyId, name: "Other", status: "active" });
    await db.update(issues).set({ assigneeAgentId: otherAgentId }).where(eq(issues.id, first.issue!.id));
    await expect(produce()).rejects.toMatchObject({ status: 409 });
    const [untouched] = await db.select().from(issues).where(eq(issues.id, first.issue!.id));
    expect(untouched.assigneeAgentId).toBe(otherAgentId);
  });

  it("allows same-mission oversight reads but keeps writes and foreign reads closed", async () => {
    const w = await world();
    const submitted = await post(w, w.childRunId, keyed("inspection-key", w.evidence));
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);

    const read = await get(w, w.oversightRunId);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({ anchorIssueId: w.issueId, requestKey: "inspection-key", recoveryNeeded: true });

    expect((await get(w, await anotherMissionRun(w))).status).toBe(409);
    expect((await get(w, await foreignRun())).status).toBe(409);
    expect((await post(w, w.oversightRunId, keyed("oversight-write", w.evidence))).status).toBe(409);
    const exact = await get(w, w.childRunId);
    expect(exact.status).toBe(200);
    expect(exact.body.requestKey).toBe("inspection-key");
  });
});
