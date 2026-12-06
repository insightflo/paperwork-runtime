import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, companies, createDb, heartbeatRuns, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { missionRoutes } from "../routes/missions.js";
import { createMissionWorkSettlement } from "../services/missions/mission-work-settlement.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { runMissionTerminalCleanup } from "../services/missions/terminal-cleanup-fence.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping knowledge-compile closeout tests: ${support.reason ?? "unsupported"}`);

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("mission-kc-closeout-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 0, day, hour));
type Seed = Awaited<ReturnType<typeof seedMission>>;

function boardApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: "board", source: "local_implicit", userId: "board-user" } as typeof req.actor;
    next();
  });
  app.use("/api", missionRoutes(db));
  app.use(errorHandler);
  return app;
}

async function seedMission(status: "active" | "completed" = "active", completedAt: Date | null = null) {
  const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "KCCloseoutCo", issuePrefix: `K${companyId.slice(0, 5)}` });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
  const [mission] = await db.insert(missions).values({
    id: missionId, companyId, ownerAgentId, title: "KC closeout mission", status,
    description: "Created automatically for workflow run: knowledge compile closeout", startedAt: at(1), completedAt,
  }).returning();
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "wf", stepsJson: [] });
  return { companyId, ownerAgentId, missionId, workflowId, mission };
}

async function addWorkflowRun(seed: Seed, status: "completed" | "running") {
  const runId = randomUUID(), completedAt = status === "completed" ? at(2) : null;
  await db.insert(workflowRuns).values({
    id: runId, workflowId: seed.workflowId, companyId: seed.companyId, missionId: seed.missionId,
    status, triggeredBy: "test", createdAt: at(1), startedAt: at(1), completedAt,
  });
  await db.insert(workflowStepRuns).values({
    id: randomUUID(), workflowRunId: runId, stepId: "step-1",
    status: status === "completed" ? "completed" : "running", startedAt: at(1), completedAt,
  });
  return runId;
}

async function addIssue(seed: Seed, input: {
  title: string; status: string; originKind: string;
  originId?: string | null; originRunId?: string | null; completedAt?: Date | null;
}) {
  const id = randomUUID();
  await db.insert(issues).values({
    id, companyId: seed.companyId, missionId: seed.missionId, title: input.title, status: input.status,
    originKind: input.originKind, originId: input.originId ?? null, originRunId: input.originRunId ?? null,
    assigneeAgentId: seed.ownerAgentId, completedAt: input.completedAt ?? null,
  });
  return id;
}

async function addLockedCompileIssue(seed: Seed, workflowRunId: string) {
  const issueId = await addIssue(seed, {
    title: "[Knowledge] Active compile", status: "in_progress",
    originKind: "mission_knowledge_compile", originId: workflowRunId, originRunId: workflowRunId,
  });
  const hbId = randomUUID();
  await db.insert(heartbeatRuns).values({
    id: hbId, companyId: seed.companyId, agentId: seed.ownerAgentId, issueId, status: "running", startedAt: at(1, 2),
  });
  await db.update(issues).set({
    checkoutRunId: hbId, executionRunId: hbId, executionAgentNameKey: "owner", executionLockedAt: at(1, 2),
  }).where(eq(issues.id, issueId));
  return { issueId, hbId };
}

const findOpenWork = (seed: Seed) => createMissionWorkSettlement(db)(seed.companyId, seed.missionId);
const reconcile = (mission: Seed["mission"]) => createOwnerActions({ db, deps: {} }).reconcileMissionStatusFromWorkflowRuns(mission);
const readMission = (id: string) => db.select().from(missions).where(eq(missions.id, id)).then((rows) => rows[0]!);
const readIssue = (id: string) => db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0]!);
const readHeartbeat = (id: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)).then((rows) => rows[0]!);
const readReopenLogs = (seed: Seed) => db.select().from(activityLog).where(and(
  eq(activityLog.entityType, "mission"), eq(activityLog.entityId, seed.missionId),
  eq(activityLog.action, "mission.reopened_for_unsettled_work"),
));

describeEP("P1-26 mission_knowledge_compile closeout and reopen guard", () => {
  it("1. completed workflow + idle todo mission_knowledge_compile does not reopen completed mission", async () => {
    const seed = await seedMission("completed", at(2));
    const runId = await addWorkflowRun(seed, "completed");
    await addIssue(seed, {
      title: "[Knowledge] Idle compile", status: "todo",
      originKind: "mission_knowledge_compile", originId: runId, originRunId: runId,
    });
    expect(await findOpenWork(seed)).toBeNull();
    expect((await reconcile(seed.mission)).status).toBe("completed");
    expect((await readMission(seed.missionId)).status).toBe("completed");
    expect(await readReopenLogs(seed)).toHaveLength(0);
  });

  it("2. active mission settles, closes oversight, cancels todo compile, preserves done compile", async () => {
    const seed = await seedMission("active");
    const runId = await addWorkflowRun(seed, "completed");
    const oversightId = await addIssue(seed, {
      title: "[OVERSIGHT] Mission owner", status: "in_progress", originKind: "mission_main_executor_oversight",
    });
    const todoCompileId = await addIssue(seed, {
      title: "[Knowledge] Todo compile", status: "todo",
      originKind: "mission_knowledge_compile", originId: runId, originRunId: runId,
    });
    const doneCompileId = await addIssue(seed, {
      title: "[Knowledge] Done compile", status: "done",
      originKind: "mission_knowledge_compile", originId: runId, originRunId: runId, completedAt: at(1, 12),
    });

    expect((await reconcile(seed.mission)).status).toBe("completed");
    expect((await readMission(seed.missionId)).status).toBe("completed");
    expect((await readIssue(oversightId)).status).toBe("done");

    const todoCompile = await readIssue(todoCompileId);
    expect(todoCompile.status).toBe("cancelled");
    expect(todoCompile.cancelledAt).not.toBeNull();

    const doneCompile = await readIssue(doneCompileId);
    expect(doneCompile.status).toBe("done");
    expect(doneCompile.cancelledAt).toBeNull();
    expect(doneCompile.completedAt?.getTime()).toBe(at(1, 12).getTime());
  });

  it("3a. lock-bearing in_progress compile does not reopen completed mission or block completed-workflow closeout", async () => {
    const completedSeed = await seedMission("completed", at(2));
    const completedRunId = await addWorkflowRun(completedSeed, "completed");
    await addLockedCompileIssue(completedSeed, completedRunId);
    expect(await findOpenWork(completedSeed)).toBeNull();
    expect((await reconcile(completedSeed.mission)).status).toBe("completed");
    expect((await readMission(completedSeed.missionId)).status).toBe("completed");
    expect(await readReopenLogs(completedSeed)).toHaveLength(0);

    for (const mode of ["reconcile", "patch"] as const) {
      const activeSeed = await seedMission("active");
      const activeRunId = await addWorkflowRun(activeSeed, "completed");
      const { issueId, hbId } = await addLockedCompileIssue(activeSeed, activeRunId);
      if (mode === "reconcile") {
        expect((await reconcile(activeSeed.mission)).status).toBe("completed");
      } else {
        const res = await request(boardApp()).patch(`/api/missions/${activeSeed.missionId}`).send({ status: "completed" });
        expect(res.status).toBe(200);
      }
      expect((await readMission(activeSeed.missionId)).status).toBe("completed");
      expect((await readHeartbeat(hbId)).status).toBe("cancelled");
      const issue = await readIssue(issueId);
      expect(issue).toMatchObject({ status: "cancelled", checkoutRunId: null, executionRunId: null, executionLockedAt: null });
      expect(issue.cancelledAt).not.toBeNull();
    }
  });

  it("3b. running workflow run keeps mission active and leaves in_progress compile + heartbeat untouched", async () => {
    const seed = await seedMission("active");
    const completedRunId = await addWorkflowRun(seed, "completed");
    await addWorkflowRun(seed, "running");
    const { issueId, hbId } = await addLockedCompileIssue(seed, completedRunId);

    expect((await reconcile(seed.mission)).status).toBe("active");
    expect((await readMission(seed.missionId)).status).toBe("active");
    expect((await readIssue(issueId)).status).toBe("in_progress");
    expect((await readHeartbeat(hbId)).status).toBe("running");
  });

  it("4. negative controls: genuine open non-oversight work still blocks, reopens, and survives completed cleanup", async () => {
    for (const originKind of ["workflow_execution", "mission_main_executor_unblock", "mission_plan_qa", "manual"] as const) {
      const seed = await seedMission("active");
      const runId = await addWorkflowRun(seed, "completed");
      const openIssueId = await addIssue(seed, {
        title: `Open ${originKind}`, status: "todo", originKind,
        originId: originKind === "workflow_execution" ? runId : null,
        originRunId: originKind === "workflow_execution" ? runId : null,
      });

      expect(await findOpenWork(seed)).toEqual({ id: openIssueId, status: "todo" });
      expect((await reconcile(seed.mission)).status).toBe("active");
      expect((await readMission(seed.missionId)).status).toBe("active");

      await db.update(missions).set({ status: "completed", completedAt: at(2) }).where(eq(missions.id, seed.missionId));
      const completedMission = await readMission(seed.missionId);
      expect((await reconcile(completedMission)).status).toBe("active");
      expect((await readMission(seed.missionId)).status).toBe("active");
      const logs = await readReopenLogs(seed);
      expect(logs).toHaveLength(1);
      expect(logs[0]!.details).toMatchObject({
        openIssueId, reason: "completed_workflow_mission_has_open_non_oversight_work",
      });

      await runMissionTerminalCleanup(db, {
        companyId: seed.companyId, missionId: seed.missionId, status: "completed",
        now: at(3), completedAt: at(3), missionSnapshot: completedMission,
      });
      const surviving = await readIssue(openIssueId);
      expect(surviving.status).toBe("todo");
      expect(surviving.cancelledAt).toBeNull();
    }
  });
});
