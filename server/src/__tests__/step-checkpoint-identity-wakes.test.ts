import { randomUUID } from "node:crypto";
import os from "node:os";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings, issues, missions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { readWorkflowAttemptProof } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import { producerAttempt } from "../services/work-products/producer-attempt.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { wakeExistingWorkflowStepIssue } from "../services/workflow/workflow-step-wake.js";
import { wakeReplacementAwareIssueRetry as wakeIssueBackedRetryAndMarkDispatching } from "../services/workflow/replacement-agent-delivery.js";
import { scheduleWorkflowStepRetry } from "../services/workflow/step-retry-scheduler.js";
import { continueCheckpointRun } from "../services/workflow/checkpoint-coarse-recovery.js";
import { scheduleStaggeredCheckpointBootResume } from "../services/workflow/checkpoint-boot-resume.js";
import { syncWorkflowRunState, type WorkflowStep } from "../services/workflow/dag-engine.js";
import { canonicalServerWorkflowResumeWake, externallyAttributedWorkflowWake, parseWorkflowStepRetryKey,
  workflowStepRetryKey } from "../services/workflow/step-checkpoint-identity.js";

vi.mock("../../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: vi.fn() }), runningProcesses: new Map(),
}));

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
const stepDef = { id: "write", name: "Write", type: "agent", agentId: "", dependencies: [] } as WorkflowStep;
const canon = { source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable",
  requestKind: "workflow_resume", requestedByActorType: "system" } as const;
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(opts: { mission?: boolean; generation?: number; retryCount?: number; status?: string; issueStatus?: string } = {}) {
  const [company] = await db.insert(companies).values({ name: `co-${randomUUID()}`, issuePrefix: randomUUID().slice(0, 8) }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "writer", status: "active",
    role: "engineer", adapterType: "codex_local", adapterConfig: { cwd: os.tmpdir() },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).returning();
  const [mission] = opts.mission
    ? await db.insert(missions).values({ companyId: company.id, ownerAgentId: agent.id, title: "m", status: "active" }).returning()
    : [null];
  const [definition] = await db.insert(workflowDefinitions).values({ companyId: company.id, name: "wf",
    description: null, stepsJson: [{ ...stepDef, agentId: agent.id }] }).returning();
  const [run] = await db.insert(workflowRuns).values({ companyId: company.id, workflowId: definition.id,
    missionId: mission?.id ?? null, status: "running", triggeredBy: "test", metadata: {} }).returning();
  const [issue] = await db.insert(issues).values({ companyId: company.id, title: "step", description: null,
    status: opts.issueStatus ?? "todo", priority: "medium", assigneeAgentId: agent.id,
    missionId: mission?.id ?? null, createdByAgentId: agent.id, originKind: "workflow_execution", originRunId: run.id }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "write",
    issueId: issue.id, status: opts.status ?? "pending", retryCount: opts.retryCount ?? 0,
    executionGeneration: opts.generation ?? 7, iterationIndex: 0, metadata: {} }).returning();
  return { company, agent, mission, definition, run, issue, stepRun, step: { ...stepDef, agentId: agent.id } as WorkflowStep };
}
const stepNow = async (f: Fixture) => (await db.select().from(workflowStepRuns)
  .where(eq(workflowStepRuns.id, f.stepRun.id)))[0]!;

async function wakeNow(f: Fixture) {
  const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.workflowStepRunId, f.stepRun.id));
  const [hb] = wake ? await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId!)) : [undefined];
  return { wake, hb };
}
async function assertCanonicalClaim(f: Fixture, expectedRetry: number, expectedGeneration: number, key: string | null) {
  const { wake } = await wakeNow(f);
  const step = await stepNow(f);
  expect(wake).toMatchObject({ ...canon, companyId: f.company.id, agentId: f.agent.id, issueId: f.issue.id,
    workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id, workflowExecutionGeneration: expectedGeneration,
    idempotencyKey: key, requestedByActorId: `workflow:${f.definition.id}`, runId: expect.any(String) });
  expect(canonicalServerWorkflowResumeWake(wake)).toBe(true);
  expect(externallyAttributedWorkflowWake(wake)).toBe(false);
  const proof = readWorkflowAttemptProof(wake);
  expect(proof).toMatchObject({ retryCount: step.retryCount, iterationIndex: step.iterationIndex,
    executionGeneration: step.executionGeneration, stepRunId: step.id, wakeupRequestId: wake.id });
  const [queued] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
    issueId: f.issue.id, status: "queued", wakeupRequestId: wake.id }).returning();
  await db.update(agentWakeupRequests).set({ runId: queued.id }).where(eq(agentWakeupRequests.id, wake.id));
  const [linked] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
  expect(linked.runId).toBe(queued.id);
  const claimed = await claimHeartbeatWithRecoveryGuard(db, queued, new Date());
  expect(claimed).toMatchObject({ id: queued.id, wakeupRequestId: wake.id, status: "running" });
  expect(await producerAttempt(db, claimed, step)).toEqual({ retryCount: expectedRetry, iterationIndex: step.iterationIndex });
}
async function wakeCall(f: Fixture, extra: Partial<Parameters<typeof wakeExistingWorkflowStepIssue>[0]> = {}) {
  const step = await stepNow(f);
  return wakeExistingWorkflowStepIssue({ db, run: f.run, definition: f.definition, step: f.step,
    stepRunId: f.stepRun.id, stepRunMetadata: step.metadata, issueId: f.issue.id,
    allowBlockedIssue: true, forceFreshSession: true, ...extra });
}

async function admitCanonical(f: Fixture) {
  const step = await stepNow(f);
  const [wake] = await insertWorkflowWakeRequest(db, { companyId: f.company.id, agentId: f.agent.id,
    issueId: f.issue.id, missionId: f.run.missionId, workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id,
    workflowExecutionGeneration: step.executionGeneration, ...canon, requestedByActorId: `workflow:${f.definition.id}`,
    idempotencyKey: null, status: "queued", payload: { issueId: f.issue.id, mutation: "workflow_resume",
      workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id } });
  const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
    issueId: f.issue.id, status: "queued", wakeupRequestId: wake.id }).returning();
  await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
  return { wake, run };
}

async function expectRejectedClaim(run: typeof heartbeatRuns.$inferSelect) {
  await expect(claimHeartbeatWithRecoveryGuard(db, run, new Date())).rejects.toThrow(/heartbeat_workflow/);
}

describe("step-checkpoint identity wakes (embedded PostgreSQL)", () => {
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("step-checkpoint-identity-");
    const url = new URL(temp.connectionString);
    if (url.hostname !== "127.0.0.1" || ["54329", "5432", "55439"].includes(url.port)) throw new Error("unsafe test DB");
    db = createDb(temp.connectionString);
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  }, 60000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });
  afterEach(() => { delete process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED; });

  it("admits an exact failed-step retry wake and proves counters end to end", async () => {
    const f = await fixture({ status: "failed", issueStatus: "blocked", generation: 7 });
    await db.update(workflowStepRuns).set({ completedAt: new Date() }).where(eq(workflowStepRuns.id, f.stepRun.id));
    const before = await stepNow(f);
    expect(await scheduleWorkflowStepRetry(db, { companyId: f.company.id, workflowRunId: f.run.id, stepRunId: f.stepRun.id,
      retryNumber: 1, maxRetries: 2, delaySeconds: 0, observedStatus: "failed", observedRetryCount: 0,
      observedCompletedAt: before.completedAt, observedLastDispatchRequestId: null, observedMetadataSnapshot: {},
      errorSummary: "boom", observedExecutionGeneration: 7 })).toMatchObject({ result: "scheduled", retryNumber: 1 });
    const after = await stepNow(f);
    await wakeIssueBackedRetryAndMarkDispatching({ db, companyId: f.company.id,
      workflowRunId: f.run.id, definition: f.definition, run: f.run, step: f.step, stepRunId: f.stepRun.id,
      stepRunMetadata: after.metadata, issueId: f.issue.id, observedRetryCount: after.retryCount,
      resumeExistingIssue: true, wakeExistingWorkflowStepIssue });
    await assertCanonicalClaim(f, 1, 7, workflowStepRetryKey(f.stepRun.id, 1));
  });

  it("admits a canonical force-fresh revalidation wake with a null key", async () => {
    const f = await fixture();
    expect(await wakeCall(f)).toBe(true);
    await assertCanonicalClaim(f, 0, 7, null);
  });

  it("preserves typed owner execution admission on a null-key owner-linked resume", async () => {
    const f = await fixture({ mission: true });
    const key = `mission-owner-execute:v1:${f.company.id}:${f.mission!.id}:${f.issue.id}:${randomUUID()}`;
    const [intent] = await db.insert(workflowTransitionEvents).values({ companyId: f.company.id,
      missionId: f.mission!.id, workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id, issueId: f.issue.id,
      eventType: "owner_execute_intent_v1", layer: "mission_owner_authority", reason: "mission_owner_execute",
      reasonCode: "mission_owner_execute", idempotencyKey: key, payload: { schemaVersion: 1,
        kind: "owner_execute_intent_v1", agentId: f.agent.id, missionId: f.mission!.id } }).returning();
    expect(await wakeCall(f, { ownerExecution: { schemaVersion: 1, actionId: intent.id,
      expectedAuthorityVersion: f.run.dispatchAuthorityVersion, expectedExecutionGeneration: 7 } })).toBe(true);
    await assertCanonicalClaim(f, 0, 7, null);
  });

  it("boot continuation reopens the step, then DAG sync emits the canonical wake", async () => {
    const f = await fixture({ status: "failed", issueStatus: "blocked" });
    process.env.PAPERCLIP_CHECKPOINT_MODEL_ENABLED = "1";
    await db.update(workflowRuns).set({ status: "failed", metadata: { checkpointPause: {
      schemaVersion: "workflow.checkpoint-pause.v1", pausedAt: new Date().toISOString() } } })
      .where(eq(workflowRuns.id, f.run.id));
    await db.update(workflowStepRuns).set({ completedAt: new Date() }).where(eq(workflowStepRuns.id, f.stepRun.id));
    let bootKey = "", bootDone = false;
    const handle = await scheduleStaggeredCheckpointBootResume({ db, ratePerMinute: 60_000,
      continueRun: async (runId, options) => { bootKey = options.idempotencyKey;
        await continueCheckpointRun(db, { runId, companyId: options.companyId, steps: [f.step] }); bootDone = true; } });
    for (let i = 0; i < 100 && !bootDone; i++) await new Promise(resolve => setTimeout(resolve, 2));
    handle.stop();
    expect(bootKey).toMatch(new RegExp(`^boot-resume:.+:${f.run.id}$`));
    expect(parseWorkflowStepRetryKey(bootKey, f.stepRun.id)).toBeNull();
    const continued = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.run.id));
    expect(continued[0]!.status).toBe("running");
    await syncWorkflowRunState(db, f.run.id);
    const step = await stepNow(f);
    await assertCanonicalClaim(f, step.retryCount, step.executionGeneration, workflowStepRetryKey(f.stepRun.id, step.retryCount));
  });

  it.each(["executionGeneration", "retryCount", "iterationIndex"] as const)(
    "rejects an end-to-end claim with stale %s", async field => {
      const f = await fixture({ retryCount: 2 });
      const { run } = await admitCanonical(f);
      const patch: Partial<typeof workflowStepRuns.$inferInsert> = field === "executionGeneration" ? { executionGeneration: 8 }
        : field === "retryCount" ? { retryCount: 3 } : { iterationIndex: 1 };
      await db.update(workflowStepRuns).set(patch).where(eq(workflowStepRuns.id, f.stepRun.id));
      await expectRejectedClaim(run);
    });

  it.each(["coalesced", "wrong-wake-run", "detached-heartbeat"] as const)(
    "rejects an end-to-end claim with %s wake evidence", async kind => {
      const f = await fixture();
      const { wake, run } = await admitCanonical(f);
      if (kind === "coalesced") await db.update(agentWakeupRequests).set({ status: "coalesced" })
        .where(eq(agentWakeupRequests.id, wake.id));
      if (kind === "wrong-wake-run") await db.update(agentWakeupRequests).set({ runId: randomUUID() })
        .where(eq(agentWakeupRequests.id, wake.id));
      if (kind === "detached-heartbeat") await db.update(heartbeatRuns).set({ wakeupRequestId: null })
        .where(eq(heartbeatRuns.id, run.id));
      await expectRejectedClaim(run);
    });

  it.each(["company", "agent", "issue", "workflow-run", "step-run"] as const)(
    "rejects cross-%s wake evidence end to end", async kind => {
      const f = await fixture(), other = await fixture();
      const { wake, run } = await admitCanonical(f);
      const patch: Partial<typeof agentWakeupRequests.$inferInsert> = kind === "company" ? { companyId: other.company.id }
        : kind === "agent" ? { agentId: other.agent.id }
        : kind === "issue" ? { issueId: other.issue.id }
        : kind === "workflow-run" ? { workflowRunId: other.run.id }
        : { workflowStepRunId: other.stepRun.id };
      await db.update(agentWakeupRequests).set(patch).where(eq(agentWakeupRequests.id, wake.id));
      await expectRejectedClaim(run);
    });

  it("rejects externally attributed or huddle wakes as canonical workflow resumes", () => {
    const base = { ...canon, requestedByActorId: "workflow:wf" };
    expect(canonicalServerWorkflowResumeWake({ ...base, source: "huddle" })).toBe(false);
    for (const actorType of ["agent", "user"]) {
      const wake = { ...base, requestedByActorType: actorType };
      expect(externallyAttributedWorkflowWake(wake)).toBe(true);
      expect(canonicalServerWorkflowResumeWake(wake)).toBe(false);
    }
  });

  it("accepts only strict positive safe integer step retry keys", () => {
    const id = randomUUID();
    expect(parseWorkflowStepRetryKey(workflowStepRetryKey(id, 1), id)).toBe(1);
    for (const key of [`workflow-step-retry:${id}:0`, `workflow-step-retry:${id}:-1`,
      `workflow-step-retry:${id}:1x`, `workflow-step-retry:${randomUUID()}:1`, `boot-resume:x:${id}:1`])
      expect(parseWorkflowStepRetryKey(key, id)).toBeNull();
  });

  it("server admission strips caller proof and stamps the live checkpoint", async () => {
    const f = await fixture({ generation: 9, retryCount: 3 });
    const attacker = { schemaVersion: 1, companyId: f.company.id, missionId: null, workflowRunId: f.run.id,
      stepRunId: f.stepRun.id, executionGeneration: 9, retryCount: 99, iterationIndex: 99, agentId: f.agent.id,
      issueId: f.issue.id, wakeupRequestId: randomUUID(), parentHeartbeatRunId: null };
    const [wake] = await insertWorkflowWakeRequest(db, { companyId: f.company.id, agentId: f.agent.id,
      issueId: f.issue.id, missionId: null, workflowRunId: f.run.id, workflowStepRunId: f.stepRun.id,
      workflowExecutionGeneration: 9, ...canon, requestedByActorId: `workflow:${f.definition.id}`,
      payload: { __paperclipWorkflowProducerAttempt: attacker } });
    const proof = readWorkflowAttemptProof(wake);
    expect(proof.retryCount).toBe(3);
    expect(proof.iterationIndex).toBe(0);
    expect(proof.wakeupRequestId).toBe(wake.id);
    expect(proof.wakeupRequestId).not.toBe(attacker.wakeupRequestId);
  });
});
