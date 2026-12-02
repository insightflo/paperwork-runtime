import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  recoveryAnalyses,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("operator-decision-shadow-", { freshMigrations: true });
  db = createDb(temp.connectionString);
}, 180_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

const definition = {
  options: [{ id: "recover", label: "Recover", description: null, facts: [], evidenceRefs: [] }],
  actions: [
    { id: "choose", label: "Choose", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true },
    { id: "hold", label: "Hold", outcome: "hold" as const, tone: "neutral" as const, requiresSelection: false },
  ],
  selection: { min: 1, max: 1 },
  comment: { mode: "optional" as const, label: "Note", placeholder: null, maxLength: 500 },
  approvedScope: ["shadow-test"],
  forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Choose the recovery path",
    evidence: [{ label: "Failed step", href: "/issues/shadow-test", location: "Issue detail > failure" }],
    interpretation: "A failed mission step requires an operator decision.",
    impact: { ifApproved: "The selected recovery path continues.", ifRejected: "Recovery remains stopped.", ifWrong: "The wrong recovery path could run." },
    unresolvedFacts: [],
    questions: ["Is this recovery path correct?"],
    recommendedNextStep: "Inspect the failed step evidence and decide.",
    requiredReviewer: "Human Operator",
  },
};

async function seedFailure() {
  const [company] = await db.insert(companies).values({
    name: `Shadow trigger ${randomUUID()}`,
    issuePrefix: `S${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}`,
  }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "owner", status: "idle" }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company.id,
    ownerAgentId: agent.id,
    title: "Shadow trigger mission",
    status: "active",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company.id,
    missionId: mission.id,
    name: "Shadow trigger workflow",
    stepsJson: [{ id: "publish", type: "tool" }],
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    workflowId: workflow.id,
    companyId: company.id,
    missionId: mission.id,
    status: "failed",
    triggeredBy: "test",
  }).returning();
  const [issue] = await db.insert(issues).values({
    companyId: company.id,
    missionId: mission.id,
    title: "Publish artifact",
    status: "blocked",
    assigneeAgentId: agent.id,
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run.id,
    stepId: "publish",
    issueId: issue.id,
    status: "failed",
    lastDispatchErrorSummary: "publish failed",
  }).returning();
  await db.insert(heartbeatRuns).values({
    companyId: company.id,
    agentId: agent.id,
    issueId: issue.id,
    workflowStepRunId: stepRun.id,
    invocationSource: "assignment",
    status: "failed",
    errorCode: "shadow-test-failure",
    error: "publish failed",
  });
  return { company, agent, mission, workflow, run, issue, stepRun };
}

function escalateInput(seed: Awaited<ReturnType<typeof seedFailure>>, requestKey: string) {
  return {
    schemaVersion: 1 as const,
    requestKey,
    priority: "high" as const,
    interactionType: "single_select" as const,
    title: "Operator recovery decision",
    description: "Choose one recovery path",
    sourceType: "mission_owner_human_input",
    sourceId: randomUUID(),
    sourceContext: {
      missionId: seed.mission.id,
      workflowId: seed.workflow.id,
      workflowRunId: seed.run.id,
      artifactRefs: [],
    },
    definition,
    issueId: seed.issue.id,
    continuationMode: "issue_current_assignee" as const,
  };
}

async function waitForShadowAnalysis(missionId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, missionId));
    if (rows.length > 0 && rows[0]!.status !== "running") return rows[0]!;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for shadow recovery analysis");
}

async function decisionRow(id: string) {
  return db.select().from(operatorDecisions).where(eq(operatorDecisions.id, id)).then((rows) => rows[0] ?? null);
}

describe("operator decision create shadow recovery trigger", () => {
  it("creates a shadow recovery analysis after a new escalate card without mutating the card", async () => {
    const seed = await seedFailure();
    const created = await operatorDecisionWriteService(db).create(
      seed.company.id,
      escalateInput(seed, `shadow-create-${randomUUID()}`),
      { type: "agent", id: seed.agent.id },
    );

    expect(created.replayed).toBe(false);
    const before = await decisionRow(created.decision.id);
    const analysis = await waitForShadowAnalysis(seed.mission.id);

    expect(analysis).toMatchObject({
      companyId: seed.company.id,
      missionId: seed.mission.id,
      workflowRunId: seed.run.id,
      shadow: true,
    });
    expect(await decisionRow(created.decision.id)).toEqual(before);
  });

  it("does not create a duplicate shadow analysis when the card create is replayed", async () => {
    const seed = await seedFailure();
    const input = escalateInput(seed, `shadow-replay-${randomUUID()}`);
    const service = operatorDecisionWriteService(db);
    const first = await service.create(seed.company.id, input, { type: "agent", id: seed.agent.id });
    const firstAnalysis = await waitForShadowAnalysis(seed.mission.id);

    const replay = await service.create(seed.company.id, input, { type: "agent", id: seed.agent.id });
    expect(replay).toMatchObject({ replayed: true, decision: { id: first.decision.id } });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, seed.mission.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(firstAnalysis.id);
  });

  it("shadow analyzer failure never rejects or breaks card creation", async () => {
    const seed = await seedFailure();
    const created = await operatorDecisionWriteService(db).create(
      seed.company.id,
      escalateInput(seed, `shadow-failure-${randomUUID()}`),
      { type: "agent", id: seed.agent.id },
    );

    expect(created.replayed).toBe(false);
    const analysis = await waitForShadowAnalysis(seed.mission.id);
    expect(analysis).toMatchObject({ status: "failed", shadow: true });
    expect(analysis.error).toContain("structured_llm_not_configured");
    expect(await decisionRow(created.decision.id)).toMatchObject({
      id: created.decision.id,
      status: "pending",
      result: null,
    });
  });
});
