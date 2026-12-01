import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { agents, companies, createDb, heartbeatRuns, inspectMigrations, issues, missions, operatorDecisions, recoveryAnalyses, workflowDefinitions, workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { missionRoutes } from "../routes/missions.js";
import { buildRecoveryFailureFingerprint, collectRecoveryAnalystInput } from "../services/recovery/recovery-analyst-collect.js";
import { runRecoveryAnalysis, validateShadowRecoveryOptions } from "../services/recovery/recovery-analyst-run.js";
import { getMissionRecoveryAnalysis, getRecoveryShadowComparison } from "../services/recovery/recovery-shadow-comparison.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const syntheticApiKey = ["sk-", "12345678901234567890"].join("");
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("recovery-analyst-step2-", { freshMigrations: true });
  db = createDb(temp.connectionString);
}, 180_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});
function validOption(fingerprint: string, overrides: Record<string, unknown> = {}) {
  return {
    optionId: `opt-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    cause: { summary: "recorded CMS intent was not applied", fingerprint, evidenceRefs: ["stepRun:seed"] },
    previousAttempts: [],
    action: { type: "cms.intent.reapply", args: { commandKey: "doc:1", releaseId: "rel-1", versionId: 1 } },
    preconditions: ["recorded intent exists"],
    expectedOutcome: "publish completes",
    risk: "low",
    executor: "system",
    needsHuman: false,
    whyThisResolvesCause: "idempotent reapply closes the recorded-to-applied gap",
    cost: { runs: 0, tokens: 0, externalCalls: 1 },
    ...overrides,
  };
}
async function seedFailure(errorCode = "cms-ingest-400") {
  const [company] = await db.insert(companies).values({
    name: `Recovery ${randomUUID()}`,
    issuePrefix: `R${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}`,
  }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "owner", status: "idle" }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company.id,
    ownerAgentId: agent.id,
    title: "Publish mission",
    status: "active",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company.id,
    missionId: mission.id,
    name: "Publish workflow",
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
    description: `contact test@example.com and use ${syntheticApiKey}`,
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run.id,
    stepId: "publish",
    issueId: issue.id,
    status: "failed",
    lastDispatchErrorSummary: "cms ingest failed",
  }).returning();
  const [heartbeat] = await db.insert(heartbeatRuns).values({
    companyId: company.id,
    agentId: agent.id,
    issueId: issue.id,
    workflowStepRunId: stepRun.id,
    invocationSource: "assignment",
    status: "failed",
    errorCode,
    error: `cms ingest rejected api_key=${syntheticApiKey}`,
    stderrExcerpt: "POST failed for test@example.com",
  }).returning();
  return { company, agent, mission, workflow, run, issue, stepRun, heartbeat };
}
function targetFromSeed(seed: Awaited<ReturnType<typeof seedFailure>>) {
  return {
    companyId: seed.company.id,
    missionId: seed.mission.id,
    workflowRunId: seed.run.id,
    stepRunId: seed.stepRun.id,
  };
}
describe("recovery_analyses migration", () => {
  it("applies the additive table on a fresh embedded PostgreSQL database", async () => {
    const state = await inspectMigrations(temp.connectionString);
    expect(state.status).toBe("upToDate");
    const columns = await db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='recovery_analyses'
      ORDER BY ordinal_position
    `);
    expect(columns.map((row) => row.column_name)).toEqual([
      "id", "company_id", "mission_id", "workflow_run_id", "fingerprint", "options",
      "model", "duration_ms", "status", "shadow", "error", "created_at", "updated_at",
    ]);
  });
});
describe("recovery analyst input collector", () => {
  it("collects bounded mission failure evidence with secrets and personal data masked", async () => {
    const seed = await seedFailure();
    const input = await collectRecoveryAnalystInput(db, targetFromSeed(seed));

    expect(input).not.toBeNull();
    expect(input?.mission.title).toBe("Publish mission");
    expect(input?.failure.stepId).toBe("publish");
    expect(input?.failure.errorCode).toBe("cms-ingest-400");
    expect(input?.failure.fingerprint).toBe(buildRecoveryFailureFingerprint({
      stepId: "publish",
      errorCode: "cms-ingest-400",
      resourceRef: seed.issue.id,
    }));
    const serialized = JSON.stringify(input);
    expect(serialized).not.toContain(syntheticApiKey);
    expect(serialized).not.toContain("test@example.com");
    expect(serialized).toContain("REDACTED");
  });
});
describe("shadow recovery option validation", () => {
  it("drops mismatched, unregistered, forbidden-needsHuman, and deterministic restart options", async () => {
    const seed = await seedFailure();
    const input = await collectRecoveryAnalystInput(db, targetFromSeed(seed));
    const fingerprint = input!.failure.fingerprint;
    const validLow = validOption(fingerprint, { optionId: "opt-11111111" });
    const validHuman = validOption(fingerprint, {
      optionId: "opt-22222222",
      action: { type: "cancel_mission", args: { missionId: seed.mission.id } },
      risk: "high",
      executor: "system",
      needsHuman: true,
    });
    const result = validateShadowRecoveryOptions([
      validLow,
      validHuman,
      validOption(fingerprint, { optionId: "opt-33333333", action: { type: "unknown.action", args: {} } }),
      validOption(fingerprint, {
        optionId: "opt-44444444",
        action: { type: "restart-workflow-from-start", args: {} },
        risk: "low",
      }),
      validOption(fingerprint, { optionId: "opt-55555555", needsHuman: true }),
      validOption(fingerprint, {
        optionId: "opt-66666666",
        action: { type: "restart-workflow-from-start", args: {} },
        risk: "high",
        executor: "system",
      }),
    ], input!);

    expect(result.options.map((option) => option.optionId)).toEqual(["opt-11111111", "opt-22222222"]);
    expect(result.dropped).toEqual(expect.arrayContaining([
      expect.objectContaining({ optionId: "opt-33333333", reason: "unregistered_action" }),
      expect.objectContaining({ optionId: "opt-44444444", reason: "risk_mismatch" }),
      expect.objectContaining({ optionId: "opt-55555555", reason: "needs_human_forbidden" }),
      expect.objectContaining({ optionId: "opt-66666666", reason: "restart_not_allowed" }),
    ]));
  });
});
describe("shadow recovery analyst run", () => {
  it("persists validated shadow options and is idempotent for the same mission fingerprint", async () => {
    const seed = await seedFailure();
    const target = targetFromSeed(seed);
    const input = await collectRecoveryAnalystInput(db, target);
    const fingerprint = input!.failure.fingerprint;
    let calls = 0;
    const callModel = async () => {
      calls += 1;
      return {
        parsedJson: { options: [validOption(fingerprint, { optionId: "opt-aaaa1111" })] },
        rawText: "{}",
        model: "deepseek-v4.1-flash",
        usage: null,
        latencyMs: 3,
        attempts: 1,
      };
    };
    const first = await runRecoveryAnalysis(db, target, {
      shadow: true,
      modelConfig: { baseUrl: "https://llm.example", apiKey: "test-key", model: "deepseek-v4.1-flash" },
      callModel,
    });
    const second = await runRecoveryAnalysis(db, target, {
      shadow: true,
      modelConfig: { baseUrl: "https://llm.example", apiKey: "test-key", model: "deepseek-v4.1-flash" },
      callModel,
    });
    expect(first).toMatchObject({ status: "completed", deduplicated: false });
    expect(second).toMatchObject({ status: "completed", deduplicated: true });
    expect(calls).toBe(1);
    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, seed.mission.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: seed.company.id,
      workflowRunId: seed.run.id,
      fingerprint,
      model: "deepseek-v4.1-flash",
      status: "completed",
      shadow: true,
    });
    expect(rows[0]?.options).toHaveLength(1);
    expect(rows[0]?.options[0]).toMatchObject({ optionId: "opt-aaaa1111", action: { type: "cms.intent.reapply" } });
  });
  it("swallows model failure, persists a failed shadow row, and consumes the fingerprint budget", async () => {
    const seed = await seedFailure();
    const target = targetFromSeed(seed);
    const deps = {
      shadow: true,
      modelConfig: { baseUrl: "https://llm.example", apiKey: "test-key", model: "deepseek-v4.1-flash" },
      callModel: async () => { throw new Error("model unavailable"); },
    };
    const first = await runRecoveryAnalysis(db, target, deps);
    const second = await runRecoveryAnalysis(db, target, deps);
    expect(first).toMatchObject({ status: "failed", deduplicated: false });
    expect(second).toMatchObject({ status: "failed", deduplicated: true });
    const rows = await db.select().from(recoveryAnalyses).where(eq(recoveryAnalyses.missionId, seed.mission.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", shadow: true });
  });
});
describe("recovery shadow comparison and read endpoint", () => {
  it("returns shadow analyses next to existing cards and computes comparison metrics", async () => {
    const seed = await seedFailure();
    const input = await collectRecoveryAnalystInput(db, targetFromSeed(seed));
    await db.insert(recoveryAnalyses).values({
      companyId: seed.company.id,
      missionId: seed.mission.id,
      workflowRunId: seed.run.id,
      fingerprint: input!.failure.fingerprint,
      options: [validOption(input!.failure.fingerprint, { optionId: "opt-top0001" })],
      model: "deepseek-v4.1-flash",
      durationMs: 5,
      status: "completed",
      shadow: true,
    });
    await db.insert(operatorDecisions).values({
      companyId: seed.company.id,
      requestKey: `moi1:${randomUUID()}`,
      requestHash: "hash",
      status: "resolved",
      priority: "high",
      interactionType: "single_select",
      title: "Recovery card",
      sourceType: "mission_owner_human_input",
      sourceId: seed.mission.id,
      sourceContext: { missionId: seed.mission.id, workflowId: seed.workflow.id, workflowRunId: seed.run.id, artifactRefs: [] },
      definition: { options: [], actions: [], selection: null, comment: { mode: "optional", label: null, placeholder: null, maxLength: 1000 }, approvedScope: [], forbiddenScope: [] },
      result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["restart-workflow-from-start"], comment: null },
      resolvedByUserId: "local-board",
      resolvedAt: new Date(),
    });
    const detail = await getMissionRecoveryAnalysis(db, seed.mission.id);
    expect(detail.analyses).toHaveLength(1);
    expect(detail.cards).toHaveLength(1);
    expect(detail.cards[0]).toMatchObject({ status: "resolved", selectedOptionIds: ["restart-workflow-from-start"] });

    const comparison = await getRecoveryShadowComparison(db, seed.company.id);
    expect(comparison.metrics.totalCards).toBeGreaterThanOrEqual(1);
    expect(comparison.metrics.restartSelectedCount).toBeGreaterThanOrEqual(1);
    expect(comparison.rows.some((row) => row.missionId === seed.mission.id && row.analystTopActionType === "cms.intent.reapply")).toBe(true);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { actor?: unknown }).actor = { type: "board", source: "local_implicit", userId: "local-board", companyId: seed.company.id };
      next();
    });
    app.use("/api", missionRoutes(db));
    app.use(errorHandler);
    const response = await request(app).get(`/api/missions/${seed.mission.id}/recovery-analysis`);
    expect(response.status).toBe(200);
    expect(response.body.analyses).toHaveLength(1);
    expect(response.body.cards).toHaveLength(1);
    expect(response.body.comparison.metrics.totalCards).toBeGreaterThanOrEqual(1);
  });
});
