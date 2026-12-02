import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { probeActiveMechanicalQaRework } from "../services/missions/tool-step-recovery-authority.js";
import { buildWorkflowReworkContract } from "../services/workflow/control-flow/rework-contract.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip mechanical QA recovery probe: ${support.reason ?? "unsupported"}`);

const NOW = new Date("2026-12-01T12:00:00.000Z");
const MIN = 60_000;
type TestDb = ReturnType<typeof createDb>;
type Contract = ReturnType<typeof buildWorkflowReworkContract>;

type SeedOptions = {
  errorSummary?: string;
  iterationIndex?: number;
  maxIterations?: number;
  boost?: number;
  contractAgeMs?: number;
  producerStatus?: string;
  backEdge?: boolean;
  includeProducerRun?: boolean;
  producerIssue?: boolean;
  dualProducer?: boolean;
  mutateContract?: (contract: Contract) => unknown;
};

describeDb("probeActiveMechanicalQaRework", () => {
  let db: TestDb;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mech-qa-recovery-probe-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function seed(options: SeedOptions = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const runId = randomUUID();
    const iteration = options.iterationIndex ?? 1;
    const maxIterations = options.maxIterations ?? 2;
    const contractCreatedAt = new Date(NOW.getTime() - (options.contractAgeMs ?? MIN));
    await db.insert(companies).values({ id: companyId, name: `ProbeCo-${companyId.slice(0, 8)}`, issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "probe mission", status: "active" });
    let producerIssueId: string | null = null;
    if (options.producerIssue) {
      producerIssueId = (await db.insert(issues).values({ companyId, missionId, title: "producer", status: "in_progress", assigneeAgentId: agentId }).returning({ id: issues.id }))[0]!.id;
    }
    const backEdges = [{ stepId: "qa-mech", when: "qa_request_changes" as const, isBackEdge: true, maxIterations }];
    const producer = {
      id: "produce", name: "Produce", type: "agent", agentId, dependencies: [],
      conditionalDependencies: options.backEdge === false ? [] : backEdges,
    };
    const secondProducer = { ...producer, id: "produce-replay" };
    const qaStep = { id: "qa-mech", name: "Mechanical QA", type: "tool", qaType: "action", agentId: "", toolNames: ["qa-content-gate"], dependencies: ["produce"] };
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "probe workflow", stepsJson: options.dualProducer ? [producer, secondProducer, qaStep] : [producer, qaStep] });
    await db.insert(workflowRuns).values({ id: runId, companyId, workflowId, missionId, status: "running", triggeredBy: "test" });
    let contract: unknown = buildWorkflowReworkContract({
      producerStepId: "produce",
      qaFeedbacks: [{ qaStepId: "qa-mech", qaIssueId: null, feedback: "fix the artifact" }],
      currentIteration: iteration - 1,
      maxIterations,
      createdAt: contractCreatedAt,
    });
    if (options.mutateContract) contract = options.mutateContract(contract as Contract);
    const metadata: Record<string, unknown> = { workflowReworkContract: contract };
    if (options.boost) metadata.qaReworkCapBoost = { amount: options.boost, reason: "test" };
    const producerStepRunId = randomUUID();
    if (options.includeProducerRun !== false) {
      await db.insert(workflowStepRuns).values({
        id: producerStepRunId, workflowRunId: runId, stepId: "produce", issueId: producerIssueId,
        status: options.producerStatus ?? "pending", iterationIndex: iteration, executionGeneration: 11, metadata,
      });
    }
    const errorSummary = options.errorSummary ?? "qa_artifact_verdict_failed";
    await db.insert(workflowStepRuns).values({
      workflowRunId: runId, stepId: "qa-mech", issueId: null, status: "failed",
      startedAt: new Date(NOW.getTime() - 10 * MIN), lastDispatchAttemptAt: new Date(NOW.getTime() - 10 * MIN),
      lastDispatchErrorAt: new Date(NOW.getTime() - 9 * MIN), lastDispatchErrorSummary: errorSummary,
      lastDispatchRequestId: `req-${randomUUID()}`,
      metadata: { toolInvocation: { dispatchError: errorSummary }, toolResult: { success: false, error: errorSummary } },
    });
    const stepRows = await db.select({ stepRun: workflowStepRuns, run: workflowRuns, definition: workflowDefinitions })
      .from(workflowStepRuns)
      .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
      .innerJoin(workflowDefinitions, eq(workflowRuns.workflowId, workflowDefinitions.id))
      .where(eq(workflowStepRuns.workflowRunId, runId));
    return {
      companyId, agentId, missionId, runId, producerStepRunId, producerIssueId, stepRows,
      row: stepRows.find((row) => row.stepRun.stepId === "qa-mech")!,
    };
  }

  function probe(seed: Awaited<ReturnType<typeof seed>>) {
    return probeActiveMechanicalQaRework({ db, companyId: seed.companyId, missionId: seed.missionId, row: seed.row, stepRows: seed.stepRows, now: NOW });
  }

  it("suppresses a fresh pending producer with exact structural rework evidence", async () => {
    const s = await seed();
    await expect(probe(s)).resolves.toEqual({ active: true, producerStepId: "produce", producerStepRunId: s.producerStepRunId, evidence: "fresh_control_flow_iteration" });
  });

  it("suppresses an old loop when a generation-bound heartbeat is live", async () => {
    const s = await seed({ contractAgeMs: 121 * MIN });
    await db.insert(heartbeatRuns).values({ companyId: s.companyId, agentId: s.agentId, status: "running", workflowStepRunId: s.producerStepRunId, workflowExecutionGeneration: 11 });
    await expect(probe(s)).resolves.toMatchObject({ active: true, evidence: "generation_bound_execution" });
  });

  it("suppresses an old loop when a generation-bound wakeup is live", async () => {
    const s = await seed({ contractAgeMs: 121 * MIN });
    await db.insert(agentWakeupRequests).values({ companyId: s.companyId, agentId: s.agentId, source: "test", status: "claimed", workflowStepRunId: s.producerStepRunId, workflowExecutionGeneration: 11 });
    await expect(probe(s)).resolves.toMatchObject({ active: true, evidence: "generation_bound_execution" });
  });

  it("uses issue-bound live execution only when it was created after the contract", async () => {
    const active = await seed({ contractAgeMs: 121 * MIN, producerIssue: true });
    await db.insert(heartbeatRuns).values({ companyId: active.companyId, agentId: active.agentId, issueId: active.producerIssueId, status: "queued", createdAt: new Date(NOW.getTime() - 120 * MIN) });
    await expect(probe(active)).resolves.toMatchObject({ active: true, evidence: "issue_bound_execution" });
    const stale = await seed({ contractAgeMs: 121 * MIN, producerIssue: true });
    await db.insert(heartbeatRuns).values({ companyId: stale.companyId, agentId: stale.agentId, issueId: stale.producerIssueId, status: "queued", createdAt: new Date(NOW.getTime() - 122 * MIN) });
    await expect(probe(stale)).resolves.toEqual({ active: false, reason: "stale_or_inactive_rework" });
  });

  it("never suppresses infra or non-exact QA failure signatures", async () => {
    for (const errorSummary of ["qa_tool_failed", "qa_artifact_runtime_checks_failed:https-links insecure", "workproduct_selector_stale_producer"]) {
      await expect(probe(await seed({ errorSummary }))).resolves.toEqual({ active: false, reason: "not_exact_qa_artifact_rejection" });
    }
  });

  it("keeps the final allowed iteration active and fails closed after the effective cap", async () => {
    await expect(probe(await seed({ iterationIndex: 2 }))).resolves.toMatchObject({ active: true });
    await expect(probe(await seed({ iterationIndex: 3 }))).resolves.toEqual({ active: false, reason: "cap_exhausted" });
    await expect(probe(await seed({ iterationIndex: 3, boost: 1 }))).resolves.toMatchObject({ active: true });
    await expect(probe(await seed({ iterationIndex: 4, boost: 1 }))).resolves.toEqual({ active: false, reason: "cap_exhausted" });
  });

  it("does not suppress a stalled pending loop outside the fresh grace window", async () => {
    await expect(probe(await seed({ contractAgeMs: 121 * MIN }))).resolves.toEqual({ active: false, reason: "stale_or_inactive_rework" });
  });

  it("fails closed for missing or invalid structural linkage", async () => {
    await expect(probe(await seed({ backEdge: false }))).resolves.toEqual({ active: false, reason: "no_structured_back_edge" });
    await expect(probe(await seed({ includeProducerRun: false }))).resolves.toEqual({ active: false, reason: "producer_step_run_missing" });
    const cases: Array<(contract: Contract) => unknown> = [
      () => null,
      (contract) => ({ ...contract, qaFeedbacks: [{ ...contract.qaFeedbacks[0]!, qaStepId: "other-qa" }] }),
      (contract) => ({ ...contract, qaFeedbacks: [{ ...contract.qaFeedbacks[0]!, qaIssueId: randomUUID() }] }),
      (contract) => ({ ...contract, qaFeedbacks: [{ ...contract.qaFeedbacks[0]!, qaIssueId: "" }] }),
      (contract) => ({ ...contract, producerStepId: " produce" }),
      (contract) => ({ ...contract, currentIteration: 1 }),
    ];
    for (const mutateContract of cases) {
      await expect(probe(await seed({ mutateContract }))).resolves.toEqual({ active: false, reason: "stale_or_inactive_rework" });
    }
  });

  it("accepts one exact active proof when several producers share the QA back-edge", async () => {
    const s = await seed({ dualProducer: true });
    await expect(probe(s)).resolves.toMatchObject({ active: true, producerStepId: "produce", evidence: "fresh_control_flow_iteration" });
  });
});
