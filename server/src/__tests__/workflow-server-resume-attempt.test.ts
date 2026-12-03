import { randomUUID } from "node:crypto";
import os from "node:os";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings, issues,
  workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertWorkflowWakeRequest } from "../services/heartbeat-workflow-wake.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { readWorkflowAttemptProof } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import { wakeExistingWorkflowStepIssue, type WorkflowStep } from "../services/workflow/dag-engine.js";
import { queueSourceIssueResume } from "../services/workflow/source-issue-recovery-accept.js";

// Admission and claim are real. The adapter is only a backstop double and must never execute.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }), runningProcesses: new Map(),
}));

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("workflow-server-resume-");
  const url = new URL(temp.connectionString);
  if (url.hostname !== "127.0.0.1" || ["54329", "5432", "55439"].includes(url.port)) throw new Error("unsafe test DB");
  db = createDb(temp.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
}, 60000);
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

type Fixture = Awaited<ReturnType<typeof fixture>>;
type WakePatch = Partial<typeof agentWakeupRequests.$inferInsert>;

async function fixture() {
  const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), workflowId = randomUUID();
  const workflowRunId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Server Resume", issuePrefix: companyId.slice(0, 8) });
  const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Writer", status: "active",
    adapterType: "codex_local", adapterConfig: { cwd: os.tmpdir() }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } }).returning();
  const step: WorkflowStep = { id: "write", name: "Write", type: "agent", agentId, dependencies: [] };
  const [definition] = await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Resume", stepsJson: [step] }).returning();
  const [run] = await db.insert(workflowRuns).values({ id: workflowRunId, companyId, workflowId, status: "running", triggeredBy: "test" }).returning();
  const [issue] = await db.insert(issues).values({ id: issueId, companyId, title: "Validate", status: "blocked",
    assigneeAgentId: agentId, originKind: "workflow_execution", originRunId: workflowRunId }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: step.id, issueId,
    status: "running", startedAt: new Date(Date.now() - 1000), retryCount: 2, executionGeneration: 7, iterationIndex: 0 }).returning();
  await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" });
  return { companyId, agentId, issueId, workflowId, workflowRunId, stepRunId, agent, definition, run, issue, step, stepRun };
}

async function wakeRunFor(f: Fixture) {
  const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.workflowStepRunId, f.stepRunId));
  if (!wake?.runId) throw new Error("server resume wake was not linked to a heartbeat");
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId));
  if (!run) throw new Error("linked heartbeat missing");
  return { wake, run };
}

async function serverResume(f: Fixture, requireOwnWake = false) {
  const accepted = await wakeExistingWorkflowStepIssue({ db, run: f.run, definition: f.definition, step: f.step,
    stepRunId: f.stepRunId, stepRunMetadata: f.stepRun.metadata, issueId: f.issueId, allowBlockedIssue: true,
    forceFreshSession: !requireOwnWake, requireOwnWake });
  if (!accepted) throw new Error("server workflow resume wake rejected");
  return wakeRunFor(f);
}

async function admit(f: Fixture, patch: WakePatch = {}) {
  const values: typeof agentWakeupRequests.$inferInsert = {
    companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, missionId: f.run.missionId,
    workflowRunId: f.workflowRunId, workflowStepRunId: f.stepRunId, workflowExecutionGeneration: 7,
    source: "assignment", triggerDetail: "system", reason: "workflow_step_runnable", requestKind: "workflow_resume",
    requestedByActorType: "system", requestedByActorId: `workflow:${f.workflowId}`, idempotencyKey: null, status: "queued",
    payload: { issueId: f.issueId, mutation: "workflow_resume", workflowRunId: f.workflowRunId, workflowStepRunId: f.stepRunId },
    ...patch,
  };
  const [wake] = await insertWorkflowWakeRequest(db, values);
  const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
    issueId: f.issueId, status: "queued", wakeupRequestId: wake.id }).returning();
  await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
  const [linked] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id));
  return { wake: linked!, run };
}

const claim = (run: typeof heartbeatRuns.$inferSelect) => claimHeartbeatWithRecoveryGuard(db, run, new Date());
async function expectClaimRejected(run: typeof heartbeatRuns.$inferSelect) {
  await expect(claim(run)).rejects.toThrow(/heartbeat_workflow/);
}

describe("canonical server workflow resume producer attempts", () => {
  it("reproduces 35e1a7ff: null-key canonical retryCount=2 resume claims without attempt_unproven", async () => {
    const f = await fixture();
    const { wake, run } = await serverResume(f);
    expect(wake).toMatchObject({ idempotencyKey: null, source: "assignment", triggerDetail: "system",
      reason: "workflow_step_runnable", requestKind: "workflow_resume", requestedByActorType: "system",
      requestedByActorId: `workflow:${f.workflowId}`, workflowExecutionGeneration: 7 });
    expect(readWorkflowAttemptProof(wake)).toMatchObject({ retryCount: 2, iterationIndex: 0, executionGeneration: 7 });
    const claimed = await claim(run);
    expect(claimed).toMatchObject({ id: run.id, status: "running", workflowStepRunId: f.stepRunId, workflowExecutionGeneration: 7 });
    expect(claimed?.startedAt).toBeInstanceOf(Date);
    expect(adapter).not.toHaveBeenCalled();
  });

  it("accepts queueSourceIssueResume/wakeExistingWorkflowStepIssue requireOwnWake with a null key", async () => {
    const f = await fixture();
    await expect(queueSourceIssueResume(db, { run: f.run, definition: f.definition, step: f.step,
      stepRun: f.stepRun, issueId: f.issueId, allowBlockedIssue: true })).resolves.toBe(true);
    const { wake, run } = await wakeRunFor(f);
    expect(wake).toMatchObject({ idempotencyKey: null, requestKind: "workflow_resume", requestedByActorType: "system" });
    expect((await claim(run))).toMatchObject({ status: "running", workflowStepRunId: f.stepRunId, workflowExecutionGeneration: 7 });
  });

  it("keeps exact internal workflow-step-retry admission compatible with null actor metadata", async () => {
    const f = await fixture();
    const { run } = await admit(f, { idempotencyKey: `workflow-step-retry:${f.stepRunId}:2`,
      source: "automation", triggerDetail: null, reason: null, requestKind: null,
      requestedByActorType: null, requestedByActorId: null });
    expect((await claim(run))).toMatchObject({ status: "running", workflowStepRunId: f.stepRunId, workflowExecutionGeneration: 7 });
  });

  it.each(["agent", "user"] as const)("rejects %s-attributed exact retry key despite canonical columns and forged proof", async actor => {
    const f = await fixture();
    const payload = { issueId: f.issueId, mutation: "workflow_resume", workflowRunId: f.workflowRunId, workflowStepRunId: f.stepRunId,
      __paperclipWorkflowProducerAttempt: { schemaVersion: 1, retryCount: 999, iterationIndex: 999 } };
    const { wake, run } = await admit(f, { idempotencyKey: `workflow-step-retry:${f.stepRunId}:2`,
      requestedByActorType: actor, requestedByActorId: `${actor}:external`, payload });
    expect(readWorkflowAttemptProof(wake)).toMatchObject({ retryCount: 2, iterationIndex: 0 });
    await expect(claim(run)).rejects.toThrow("heartbeat_workflow_attempt_unproven");
  });

  it("rejects a null-key noncanonical wake at retryCount=2", async () => {
    const f = await fixture();
    const { run } = await admit(f, { source: "automation", triggerDetail: null, reason: null, requestKind: null,
      requestedByActorType: "system", requestedByActorId: "workflow:other" });
    await expect(claim(run)).rejects.toThrow("heartbeat_workflow_attempt_unproven");
  });

  it.each(["source", "triggerDetail", "reason", "requestKind", "requestedByActorType", "requestedByActorId"] as const)(
    "rejects a canonical null-key wake with mutated %s", async column => {
      const f = await fixture();
      const { wake, run } = await admit(f);
      const patch: WakePatch = column === "source" ? { source: "automation" }
        : column === "triggerDetail" ? { triggerDetail: "manual" }
        : column === "reason" ? { reason: "issue_assigned" }
        : column === "requestKind" ? { requestKind: "create" }
        : column === "requestedByActorType" ? { requestedByActorType: null }
        : { requestedByActorId: "operator:not-workflow" };
      await db.update(agentWakeupRequests).set(patch).where(eq(agentWakeupRequests.id, wake.id));
      await expect(claim(run)).rejects.toThrow("heartbeat_workflow_attempt_unproven");
    });

  it.each(["wrong-step", "wrong-number", "malformed"] as const)("rejects %s workflow retry key", async kind => {
    const f = await fixture();
    const key = kind === "wrong-step" ? `workflow-step-retry:${randomUUID()}:2`
      : kind === "wrong-number" ? `workflow-step-retry:${f.stepRunId}:3`
      : `workflow-step-retry:${f.stepRunId}:not-a-number`;
    const { run } = await admit(f, { idempotencyKey: key });
    await expect(claim(run)).rejects.toThrow("heartbeat_workflow_attempt_unproven");
  });

  it.each(["stale-generation", "stale-retry", "stale-iteration", "coalesced", "wrong-run"] as const)(
    "rejects server resume proof with %s binding", async kind => {
      const f = await fixture();
      const { wake, run } = await admit(f);
      if (kind === "stale-generation") await db.update(workflowStepRuns).set({ executionGeneration: 8 }).where(eq(workflowStepRuns.id, f.stepRunId));
      if (kind === "stale-retry") await db.update(workflowStepRuns).set({ retryCount: 3 }).where(eq(workflowStepRuns.id, f.stepRunId));
      if (kind === "stale-iteration") await db.update(workflowStepRuns).set({ iterationIndex: 1 }).where(eq(workflowStepRuns.id, f.stepRunId));
      if (kind === "coalesced") await db.update(agentWakeupRequests).set({ status: "coalesced" }).where(eq(agentWakeupRequests.id, wake.id));
      if (kind === "wrong-run") await db.update(agentWakeupRequests).set({ runId: randomUUID() }).where(eq(agentWakeupRequests.id, wake.id));
      await expectClaimRejected(run);
    });

  it.each(["foreign-company", "foreign-agent", "foreign-issue", "foreign-run", "foreign-step"] as const)(
    "rejects %s wake evidence", async kind => {
      const f = await fixture(), other = await fixture();
      const { wake, run } = await admit(f);
      const patch: WakePatch = kind === "foreign-company" ? { companyId: other.companyId }
        : kind === "foreign-agent" ? { agentId: other.agentId }
        : kind === "foreign-issue" ? { issueId: other.issueId }
        : kind === "foreign-run" ? { workflowRunId: other.workflowRunId }
        : { workflowStepRunId: other.stepRunId };
      await db.update(agentWakeupRequests).set(patch).where(eq(agentWakeupRequests.id, wake.id));
      await expectClaimRejected(run);
    });
});
