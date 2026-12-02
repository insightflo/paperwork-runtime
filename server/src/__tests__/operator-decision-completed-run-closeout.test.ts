import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, missions, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { sessionDb } from "./mission-superseded-plan-closeout.fixture.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping operator completed-run closeout tests: ${support.reason ?? "unsupported"}`);

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("operator-completed-closeout-");
  db = createDb(temp.connectionString);
}, 60_000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 0, day, hour));
const review = {
  schemaVersion: "human-review-v1" as const,
  decisionSubject: "Choose the recovery continuation",
  evidence: [{ label: "Run", href: "/missions/run", location: "Mission detail" }],
  interpretation: "A mission recovery decision is requested.",
  impact: { ifApproved: "The selected continuation runs.", ifRejected: "The continuation remains stopped.", ifWrong: "Wrong work may continue." },
  unresolvedFacts: [], questions: ["Approve?"], recommendedNextStep: "Inspect and decide.", requiredReviewer: "Human Operator",
};
const definition = {
  options: [], selection: null,
  actions: [{ id: "approve", label: "Approve", outcome: "approve" as const, tone: "primary" as const, requiresSelection: false }],
  comment: { mode: "disabled" as const, label: null, placeholder: null, maxLength: 0 },
  approvedScope: [], forbiddenScope: [], humanReview: review,
};

async function seedMission() {
  const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "DecisionCo", issuePrefix: `D${companyId.slice(0, 5)}` });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Decision mission", status: "active" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "wf", stepsJson: [] });
  return { companyId, ownerAgentId, missionId, workflowId };
}
type Seed = Awaited<ReturnType<typeof seedMission>>;

async function addRun(seed: Seed, status: string, createdAt: Date, completedAt?: Date, workflowId = seed.workflowId) {
  const runId = randomUUID(), stepRunId = randomUUID();
  await db.insert(workflowRuns).values({
    id: runId, workflowId, companyId: seed.companyId, missionId: seed.missionId, status,
    triggeredBy: "test", createdAt, startedAt: createdAt, completedAt: completedAt ?? null,
  });
  await db.insert(workflowStepRuns).values({
    id: stepRunId, workflowRunId: runId, stepId: "step",
    status: status === "completed" ? "completed" : status === "failed" ? "failed" : "running",
    startedAt: createdAt, completedAt: completedAt ?? null,
  });
  return { runId, stepRunId };
}

function cardInput(seed: Seed, requestKey: string, runId: string | null) {
  return {
    schemaVersion: 1 as const, requestKey, priority: "high" as const, interactionType: "action" as const,
    title: "Recover mission", description: "Choose a bounded continuation",
    sourceType: "workflow_validation", sourceId: randomUUID(),
    sourceContext: {
      missionId: seed.missionId, workflowId: seed.workflowId, workflowRunId: runId, artifactRefs: [],
      targetSnapshot: runId ? { workflowRunId: runId, workflowRunStatus: "failed" } : null,
    },
    definition, issueId: null, continuationMode: "none" as const,
  };
}
const create = (seed: Seed, input: ReturnType<typeof cardInput>) =>
  operatorDecisionWriteService(db).create(seed.companyId, input, { type: "user", id: "board" });
const rowsFor = (seed: Seed) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, seed.companyId));

async function proofSeed() {
  const seed = await seedMission();
  const failed = await addRun(seed, "failed", at(1));
  const completed = await addRun(seed, "completed", at(3), at(4));
  return { ...seed, failed, completed };
}

async function waitForMissionRowWaiter(applicationName: string) {
  const deadline = Date.now() + 5_000;
  let rows: Array<Record<string, unknown>> = [];
  while (Date.now() < deadline) {
    rows = await db.$client.unsafe<Array<Record<string, unknown>>>(
      "select pid, wait_event_type, wait_event, query from pg_stat_activity where application_name = $1",
      [applicationName],
    );
    if (rows.some((row) => row.wait_event_type === "Lock" && ["transactionid", "tuple"].includes(String(row.wait_event))
      && String(row.query).toLowerCase().includes('from "missions"') && String(row.query).toLowerCase().includes("for update"))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for mission row lock waiter: ${JSON.stringify(rows)}`);
}

describeEP("operator decision completed-run closeout", () => {
  it("rejects a new card when the unique latest mission run is completed", async () => {
    const seed = await proofSeed();
    await expect(create(seed, cardInput(seed, `p046-new-${randomUUID()}`, seed.failed.runId))).rejects.toMatchObject({
      status: 409, message: "mission_terminal_operator_decision_rejected",
      details: { reason: "mission_latest_workflow_run_completed", missionId: seed.missionId },
    });
    expect(await rowsFor(seed)).toHaveLength(0);
  });

  it("admits cards when a newer failed, pending, or running run removes latest-completed proof", async () => {
    for (const status of ["failed", "pending", "running"] as const) {
      const seed = await seedMission();
      const oldFailed = await addRun(seed, "failed", at(1));
      await addRun(seed, "completed", at(2), at(2, 1));
      await addRun(seed, status, at(3));
      const created = await create(seed, cardInput(seed, `p046-${status}-${randomUUID()}`, oldFailed.runId));
      expect(created.replayed).toBe(false);
      expect(await rowsFor(seed)).toHaveLength(1);
    }
  });

  it("preserves active-mission admission when the mission has no workflow runs", async () => {
    const seed = await seedMission();
    const created = await create(seed, cardInput(seed, `p046-no-runs-${randomUUID()}`, null));
    expect(created.replayed).toBe(false);
    expect(await rowsFor(seed)).toHaveLength(1);
  });

  it("uses mission-wide latest ordering across multiple workflow definitions", async () => {
    const seed = await seedMission();
    const otherWorkflowId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: otherWorkflowId, companyId: seed.companyId, missionId: seed.missionId, name: "other", stepsJson: [] });
    const failed = await addRun(seed, "failed", at(1), undefined, seed.workflowId);
    await addRun(seed, "completed", at(3), at(4), otherWorkflowId);
    await expect(create(seed, cardInput(seed, `p046-multi-${randomUUID()}`, failed.runId))).rejects.toMatchObject({
      status: 409, message: "mission_terminal_operator_decision_rejected",
    });
    expect(await rowsFor(seed)).toHaveLength(0);
  });

  it("does not let an exact non-lifetime replay bypass the completed-run gate", async () => {
    const seed = await seedMission();
    const failed = await addRun(seed, "failed", at(1));
    const input = cardInput(seed, `p046-exact-${randomUUID()}`, failed.runId);
    const first = await create(seed, input);
    expect(first.replayed).toBe(false);
    await addRun(seed, "completed", at(3), at(4));
    await expect(create(seed, input)).rejects.toMatchObject({
      status: 409, message: "mission_terminal_operator_decision_rejected",
    });
    expect(await rowsFor(seed)).toHaveLength(1);
  });

  it("waits behind missions FOR UPDATE and rejects after committed completed-run proof", async () => {
    const seed = await seedMission();
    const failed = await addRun(seed, "failed", at(1));
    const input = cardInput(seed, `p046-race-${randomUUID()}`, failed.runId);
    const applicationName = `p046-create-${randomUUID().slice(0, 8)}`;
    const raceDb = sessionDb(temp.connectionString, applicationName);
    const blockerSql = await db.$client.reserve();
    let releaseBlocker = () => {};
    let blockerOpen = false;
    try {
      await blockerSql.unsafe("begin");
      blockerOpen = true;
      await blockerSql.unsafe("select id from missions where id = $1 for update", [seed.missionId]);
      const completedRunId = randomUUID(), completedStepRunId = randomUUID();
      const blockerDone = (async () => {
        await blockerSql.unsafe(
          "insert into workflow_runs (id, workflow_id, company_id, mission_id, status, triggered_by, created_at, started_at, completed_at) values ($1, $2, $3, $4, 'completed', 'test', $5, $5, $6)",
          [completedRunId, seed.workflowId, seed.companyId, seed.missionId, at(3).toISOString(), at(4).toISOString()],
        );
        await blockerSql.unsafe(
          "insert into workflow_step_runs (id, workflow_run_id, step_id, status, started_at, completed_at) values ($1, $2, 'step', 'completed', $3, $4)",
          [completedStepRunId, completedRunId, at(3).toISOString(), at(4).toISOString()],
        );
        await new Promise<void>((resolve) => { releaseBlocker = () => resolve(); });
        await blockerSql.unsafe("commit");
        blockerOpen = false;
      })().catch((error) => error);
      const write = operatorDecisionWriteService(raceDb).create(seed.companyId, input, { type: "user", id: "board" })
        .then(() => "created", (error) => error);
      await waitForMissionRowWaiter(applicationName);
      releaseBlocker();
      const blockerResult = await blockerDone;
      if (blockerResult instanceof Error) throw blockerResult;
      expect(await write).toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
      expect(await rowsFor(seed)).toHaveLength(0);
    } finally {
      releaseBlocker();
      if (blockerOpen) await blockerSql.unsafe("rollback").catch(() => {});
      blockerSql.release();
      await raceDb.$client.end({ timeout: 5 });
    }
  });
});
