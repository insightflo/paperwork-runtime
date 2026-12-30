import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issueComments, issues, issueWorkProducts,
  missionPlanQaVerdicts, missions, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowTransitionEvents } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildMissionRevisionContext } from "../services/missions/mission-revision-context.js";
import { buildRevisionMissionPlanningDescription } from "../services/missions/mission-revision-planning.js";
import { finalizeRunTerminal } from "../services/workflow/run-terminal-boundary.js";
import { recoverTerminalRun } from "../services/workflow/run-recovery-authority.js";
import { buildMissionOwnerPlanningContext } from "../services/missions/mission-owner-planning-context.js";
import { buildStepInputManifest } from "../services/step-input-manifest.js";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils/runtime-brief";

describe("DB-only revision planning context", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  beforeAll(async () => { temp = await startEmbeddedPostgresTestDatabase("revision-context-"); db = createDb(temp.connectionString); }, 60_000);
  afterAll(async () => { await temp?.cleanup(); });

  // [S1-32] 종결 울타리(run-terminal-boundary)를 통과한 원본 실행의 산출물 검증용 헬퍼.
  const finalizeFenced = (world: { runId: string; companyId: string }, decision: "completed" | "failed" | "cancelled") =>
    finalizeRunTerminal(db, { runId: world.runId, companyId: world.companyId, expectedAuthorityVersion: 0, decision,
      cause: { policy: "outcome_convergence", discovery: "engine_recompute", origin: "dag_engine" },
      gatePolicy: "immediate", now: new Date(), stepRuns: [] });

  /** [S1-32] 수정 미션의 원본 실행 시드: 완료 단계에 실제 승인(admittedProducer) 시도 N개.
   *  attempts[i] 는 i+1번째 시도의 (retryCount, iterationIndex)이고 세대는 1, 2, … 순서로 오른다.
   *  각 시도는 자기 시점의 단계 신원으로 승인된 하트비트와 그 산출물을 남긴다. */
  async function seedRevisionSourceRun(attempts: ReadonlyArray<{ retryCount: number; iterationIndex: number }>) {
    const companyId = randomUUID(), agentId = randomUUID(), sourceId = randomUUID(), revisionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Fenced revision", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "operator", adapterType: "process" });
    await db.insert(missions).values({ id: sourceId, companyId, ownerAgentId: agentId, title: "Source" });
    const [definition] = await db.insert(workflowDefinitions).values({ companyId, name: "Source", stepsJson: [] }).returning();
    const [run] = await db.insert(workflowRuns).values({ companyId, missionId: sourceId,
      workflowId: definition.id, triggeredBy: "manual" }).returning();
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, run.id));
    const [issue] = await db.insert(issues).values({ companyId, missionId: sourceId, title: "Action",
      issueNumber: 1, identifier: randomUUID() }).returning();
    const [step] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "produce",
      issueId: issue.id, status: "running", executionGeneration: 1,
      retryCount: attempts[0]!.retryCount, iterationIndex: attempts[0]!.iterationIndex }).returning();
    const made: Array<{ heartbeatId: string; productId: string; executionGeneration: number }> = [];
    for (const [index, attempt] of attempts.entries()) {
      const executionGeneration = index + 1;
      await db.update(workflowStepRuns).set({ executionGeneration, retryCount: attempt.retryCount,
        iterationIndex: attempt.iterationIndex }).where(eq(workflowStepRuns.id, step.id));
      const heartbeatId = randomUUID();
      await admittedProducer(db, { companyId, agentId, issueId: issue.id, stepRunId: step.id, heartbeatId });
      const producer = { schemaVersion: "workflow.work-product-producer.v1", companyId, missionId: sourceId,
        workflowRunId: run.id, stepRunId: step.id, stepId: step.stepId, executionGeneration,
        retryCount: attempt.retryCount, iterationIndex: attempt.iterationIndex, heartbeatRunId: heartbeatId };
      const [product] = await db.insert(issueWorkProducts).values({ companyId, issueId: issue.id,
        title: `Output ${index + 1}`, type: "artifact", provider: "local", status: "active",
        createdByRunId: heartbeatId, sourceExecutionGeneration: executionGeneration,
        metadata: { sha256: `${"a".repeat(63)}${index}`, workflowProducer: producer } }).returning();
      made.push({ heartbeatId, productId: product!.id, executionGeneration });
    }
    await db.update(workflowStepRuns).set({ status: "completed" }).where(eq(workflowStepRuns.id, step.id));
    await db.insert(missions).values({ id: revisionId, companyId, ownerAgentId: agentId, title: "Revision",
      sourceMissionId: sourceId, sourceWorkflowRunId: run.id });
    return { companyId, agentId, sourceId, revisionId, runId: run.id, issueId: issue.id,
      stepRunId: step.id, attempts: made };
  }
  it("carries scoped attempts, durable verdicts and products through description, owner input, manifest and runtime brief", async () => {
    const companyId = randomUUID(), ownerAgentId = randomUUID(), sourceId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Revision context", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", role: "operator", adapterType: "process" });
    await db.insert(missions).values({ id: sourceId, companyId, ownerAgentId, title: "Source" });
    const [definition] = await db.insert(workflowDefinitions).values({ companyId, name: "Source", stepsJson: [] }).returning();
    const [run] = await db.insert(workflowRuns).values({ companyId, missionId: sourceId, workflowId: definition.id, triggeredBy: "manual" }).returning();
    const [issue] = await db.insert(issues).values({ companyId, missionId: sourceId, title: "Action", issueNumber: 1, identifier: randomUUID() }).returning();
    const [step] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "produce", issueId: issue.id,
      status: "completed", executionGeneration: 2, retryCount: 1, iterationIndex: 3 }).returning();
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, run.id));
    await db.update(workflowStepRuns).set({ status: "running" }).where(eq(workflowStepRuns.id, step.id));
    const heartbeatId = randomUUID();
    await admittedProducer(db, { companyId, agentId: ownerAgentId, issueId: issue.id, stepRunId: step.id, heartbeatId, status: "failed" });
    const [heartbeat] = await db.update(heartbeatRuns).set({ errorCode: "timeout", error: "FORBIDDEN_ERROR_PROSE",
      stdoutExcerpt: "FORBIDDEN_STDOUT", stderrExcerpt: "FORBIDDEN_STDERR" }).where(eq(heartbeatRuns.id, heartbeatId)).returning();
    await db.update(workflowStepRuns).set({ status: "completed" }).where(eq(workflowStepRuns.id, step.id));
    await db.insert(heartbeatRuns).values({ companyId, agentId: ownerAgentId, issueId: issue.id,
      workflowStepRunId: step.id, workflowExecutionGeneration: 1, status: "failed", errorCode: "STALE_GENERATION" });
    const foreignCompanyId = randomUUID(), foreignAgentId = randomUUID();
    await db.insert(companies).values({ id: foreignCompanyId, name: "Foreign", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: foreignAgentId, companyId: foreignCompanyId, name: "Foreign", role: "operator", adapterType: "process" });
    await db.insert(heartbeatRuns).values({ companyId: foreignCompanyId, agentId: foreignAgentId, issueId: issue.id,
      workflowStepRunId: step.id, workflowExecutionGeneration: 2, errorCode: "FOREIGN_HEARTBEAT" });
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue.id, body: "FORBIDDEN_COMMENT pass retry approve" }).returning();
    await db.insert(missionPlanQaVerdicts).values([
      { companyId, missionId: sourceId, planQaIssueId: issue.id, sourceRunId: heartbeat.id, decisionHash: "official", verdict: "request_changes" },
      { companyId, missionId: sourceId, planQaIssueId: issue.id, sourceRunId: heartbeat.id, sourceCommentId: comment.id,
        decisionHash: "legacy", verdict: "LEGACY_VERDICT" },
    ]);
    await db.insert(workflowTransitionEvents).values({ companyId, missionId: sourceId, workflowRunId: run.id,
      workflowStepRunId: step.id, issueId: issue.id, heartbeatRunId: heartbeat.id, eventType: "workflow_validation_verdict",
      layer: "workflow_validation", reason: "workflow_api", verdict: "request_changes", payload: { kind: "workflow_validation_verdict" } });
    const producer = { schemaVersion: "workflow.work-product-producer.v1", companyId, missionId: sourceId,
      workflowRunId: run.id, stepRunId: step.id, stepId: step.stepId, executionGeneration: 2, retryCount: 1,
      iterationIndex: 3, heartbeatRunId: heartbeat.id };
    const [product] = await db.insert(issueWorkProducts).values({ companyId, issueId: issue.id, title: "Output", type: "artifact",
      provider: "local", status: "active", createdByRunId: heartbeat.id, sourceExecutionGeneration: 2,
      metadata: { sha256: "a".repeat(64), workflowProducer: producer, notes: "FORBIDDEN_METADATA" } }).returning();
    await db.insert(issueWorkProducts).values({ companyId, issueId: issue.id, title: "Unproven", type: "artifact",
      provider: "local", status: "active", metadata: { sha256: "b".repeat(64) } });
    await db.insert(operatorDecisions).values({ companyId, requestKey: randomUUID(), requestHash: randomUUID(),
      interactionType: "single_select", title: "Choose", description: "FORBIDDEN_DECISION_PROSE", sourceType: "mission", sourceId,
      sourceContext: { missionId: sourceId, workflowId: definition.id, workflowRunId: run.id, artifactRefs: [] },
      definition: { options: [{ id: "revise", label: "Revise", description: null, facts: [], evidenceRefs: [] }],
        actions: [], selection: { min: 1, max: 1 }, comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [] } });
    const [revision] = await db.insert(missions).values({ companyId, ownerAgentId, title: "Revision", sourceMissionId: sourceId,
      sourceWorkflowRunId: run.id }).returning();
    const context = await buildMissionRevisionContext(db, { companyId, missionId: revision.id });
    expect(context?.steps[0]).toMatchObject({ stepId: "produce", status: "completed", retryCount: 1, iterationIndex: 3, errorCode: "timeout" });
    expect(context?.workProducts).toEqual([expect.objectContaining({ id: product.id, sha256: "a".repeat(64), producer })]);
    expect(context?.planQaVerdicts.map(v => v.verdict)).toEqual(["request_changes"]);
    expect(context?.workflowQaVerdicts.map(v => v.verdict)).toEqual(["request_changes"]);
    expect(context?.operatorDecisions[0]).toMatchObject({ status: "pending", optionIds: ["revise"] });
    expect(JSON.stringify(context)).not.toMatch(/FORBIDDEN|LEGACY_VERDICT|STALE_GENERATION|FOREIGN_HEARTBEAT|Unproven/);
    const description = await buildRevisionMissionPlanningDescription(db, { companyId, missionId: revision.id,
      title: revision.title, description: null, runnableRosterLines: [] });
    expect(description).toContain("BEGIN MISSION REVISION CONTEXT");
    expect(description).toContain(product.id);
    const owner = await buildMissionOwnerPlanningContext(db, { companyId, missionId: revision.id });
    expect(owner.revisionContext).toEqual(context);
    const manifest = buildStepInputManifest({ taskKey: `issue:${issue.id}`, context: { paperclipMissionOwnerPlanningContext: owner } });
    const brief = buildPaperclipRuntimeBrief({ paperclipStepInputManifest: manifest });
    expect(brief).toContain("BEGIN MISSION REVISION CONTEXT");
    expect(brief).toContain(product.id);
    expect(brief).not.toMatch(/FORBIDDEN|LEGACY_VERDICT/);
    await expect(buildMissionRevisionContext(db, { companyId: randomUUID(), missionId: revision.id })).rejects.toThrow();
    expect(await buildMissionRevisionContext(db, { companyId, missionId: sourceId })).toBeNull();
  });

  it("(A) lists the completed step's product of a source run fenced by the real terminal boundary, for every terminal decision", async () => {
    for (const decision of ["completed", "failed", "cancelled"] as const) {
      const world = await seedRevisionSourceRun([{ retryCount: 0, iterationIndex: 0 }]);
      const active = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
      expect(active?.workProducts.map(p => p.id)).toEqual([world.attempts[0]!.productId]);
      expect((await finalizeFenced(world, decision)).kind).toBe("finalized");
      const [fencedStep] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.stepRunId));
      const [heartbeat] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, world.attempts[0]!.heartbeatId));
      expect(fencedStep!.executionGeneration).toBeGreaterThan(heartbeat!.workflowExecutionGeneration ?? -1);
      const fenced = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
      expect(fenced?.workProducts).toEqual(active?.workProducts);
      expect(fenced?.steps[0]?.attempts.map(a => a.heartbeatRunId)).toEqual([world.attempts[0]!.heartbeatId]);
    }
  }, 60_000);

  it("(B) after a retry and after a rework only the last attempt's product is listed, before and after the run ends", async () => {
    const scenarios: ReadonlyArray<{
      label: string; attempts: ReadonlyArray<{ retryCount: number; iterationIndex: number }>;
    }> = [
      { label: "retry", attempts: [{ retryCount: 0, iterationIndex: 0 }, { retryCount: 1, iterationIndex: 0 }] },
      { label: "rework", attempts: [{ retryCount: 0, iterationIndex: 0 }, { retryCount: 0, iterationIndex: 1 }] },
    ];
    for (const { label, attempts } of scenarios) {
      const world = await seedRevisionSourceRun(attempts);
      const active = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
      expect(active?.workProducts.map(p => p.id), `${label}: active run lists only the last attempt`)
        .toEqual([world.attempts[1]!.productId]);
      expect((await finalizeFenced(world, "completed")).kind).toBe("finalized");
      const fenced = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
      expect(fenced?.workProducts.map(p => p.id), `${label}: fenced run lists only the last attempt`)
        .toEqual([world.attempts[1]!.productId]);
      expect(JSON.stringify(fenced?.workProducts)).not.toContain(world.attempts[0]!.productId);
    }
  }, 60_000);

  it("(C) a fenced run still excludes foreign, unproven, mismatching, unstamped, retired and unfinished-step products", async () => {
    const world = await seedRevisionSourceRun([{ retryCount: 0, iterationIndex: 0 }]);
    const good = world.attempts[0]!;
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, world.stepRunId));
    const baseProducer = { schemaVersion: "workflow.work-product-producer.v1", companyId: world.companyId,
      missionId: world.sourceId, workflowRunId: world.runId, stepRunId: world.stepRunId, stepId: step!.stepId,
      executionGeneration: good.executionGeneration, retryCount: step!.retryCount, iterationIndex: step!.iterationIndex,
      heartbeatRunId: good.heartbeatId };
    const excluded = async (over: { companyId?: string; producer?: Record<string, unknown>; sha256?: string | null;
      status?: string; createdByRunId?: string | null; sourceExecutionGeneration?: number } = {}) => {
      const [row] = await db.insert(issueWorkProducts).values({ companyId: over.companyId ?? world.companyId,
        issueId: world.issueId, title: "Excluded", type: "artifact", provider: "local", status: over.status ?? "active",
        createdByRunId: over.createdByRunId === undefined ? good.heartbeatId : over.createdByRunId,
        sourceExecutionGeneration: over.sourceExecutionGeneration ?? good.executionGeneration,
        metadata: { sha256: over.sha256 === undefined ? "c".repeat(64) : over.sha256,
          workflowProducer: over.producer ?? baseProducer } }).returning();
      return row!.id;
    };
    const foreignCompanyId = randomUUID();
    await db.insert(companies).values({ id: foreignCompanyId, name: "Fenced foreign", issuePrefix: randomUUID() });
    const excludedIds = [
      await excluded({ companyId: foreignCompanyId }),
      await excluded({ producer: { ...baseProducer, workflowRunId: randomUUID() } }),
      await excluded({ createdByRunId: null, producer: { ...baseProducer, heartbeatRunId: randomUUID() } }),
      await excluded({ producer: { ...baseProducer, executionGeneration: 99 }, sourceExecutionGeneration: 99 }),
      await excluded({ producer: { ...baseProducer, heartbeatRunId: randomUUID() } }),
      await excluded({ sha256: null }),
      await excluded({ sha256: "not-a-hash" }),
    ];
    for (const status of ["archived", "failed", "draft", "changes_requested"]) excludedIds.push(await excluded({ status }));
    const [secondIssue] = await db.insert(issues).values({ companyId: world.companyId, missionId: world.sourceId,
      title: "Later", issueNumber: 2, identifier: randomUUID() }).returning();
    const [runningStep] = await db.insert(workflowStepRuns).values({ workflowRunId: world.runId, stepId: "pending",
      issueId: secondIssue!.id, status: "running", executionGeneration: 1, retryCount: 0, iterationIndex: 0 }).returning();
    const runningHeartbeatId = randomUUID();
    await admittedProducer(db, { companyId: world.companyId, agentId: world.agentId, issueId: secondIssue!.id,
      stepRunId: runningStep!.id, heartbeatId: runningHeartbeatId });
    excludedIds.push(await excluded({ createdByRunId: runningHeartbeatId, producer: { ...baseProducer,
      stepRunId: runningStep!.id, stepId: runningStep!.stepId, heartbeatRunId: runningHeartbeatId } }));
    expect((await finalizeFenced(world, "completed")).kind).toBe("finalized");
    const context = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
    expect(context?.workProducts.map(p => p.id)).toEqual([good.productId]);
    for (const id of excludedIds) expect(JSON.stringify(context)).not.toContain(id);
  }, 60_000);

  it("(D) a recovered run that is active again hides the fenced older products exactly like the base rule", async () => {
    const world = await seedRevisionSourceRun([{ retryCount: 0, iterationIndex: 0 }]);
    expect((await finalizeFenced(world, "completed")).kind).toBe("finalized");
    const fenced = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
    expect(fenced?.workProducts.map(p => p.id)).toEqual([world.attempts[0]!.productId]);
    const recovered = await recoverTerminalRun(db, { runId: world.runId, companyId: world.companyId,
      expectedAuthorityVersion: 0, expectedDecision: "completed", recoveryKind: "manual_resume",
      requestedBy: "board", now: new Date() });
    expect(recovered.kind).toBe("recovered");
    const after = await buildMissionRevisionContext(db, { companyId: world.companyId, missionId: world.revisionId });
    expect(after?.workProducts).toEqual([]);
  }, 60_000);

  it("(E) the planning description of a revision mission shows the fenced product", async () => {
    const world = await seedRevisionSourceRun([{ retryCount: 0, iterationIndex: 0 }]);
    expect((await finalizeFenced(world, "completed")).kind).toBe("finalized");
    const description = await buildRevisionMissionPlanningDescription(db, { companyId: world.companyId,
      missionId: world.revisionId, title: "Revision", description: null, runnableRosterLines: [] });
    expect(description).toContain("BEGIN MISSION REVISION CONTEXT");
    expect(description).toContain(world.attempts[0]!.productId);
  }, 60_000);
});
