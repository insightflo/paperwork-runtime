import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issueWorkProducts,
  issues,
  missionAgentRuntimes,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HEARTBEAT_ACTUAL_DRAIN_EVENT_TYPE, readQaRemediationActualDrain } from "../services/heartbeat-actual-drain.js";
import { recoverTerminalUnsettledRuns } from "../services/heartbeat-finalization/recovery.js";
import { reapStaleBusyMissionRuntimes } from "../services/missions/mission-runtime-manager.js";
import { cancelWorkflowRunWithCleanup } from "../services/workflow/workflow-cancellation.js";
import {
  parseQaRemediationPreparation,
  qaRemediationPreparationKey,
} from "../services/workflow/control-flow/qa-remediation-preparation-contract.js";
import { hashQaCorrectionPayload } from "../services/workflow/control-flow/qa-correction-contract.js";
import { WORKFLOW_ATTEMPT_PROOF_KEY } from "../services/heartbeat-finalization/workflow-attempt-proof.js";
import { PYTHON } from "./helpers/qa-remediation-parent-death-harness.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip P1-27b drain recovery tests: ${support.reason ?? "unsupported"}`);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const DEAD_PID = 999999999;

describeEP("P1-27b dead terminal actual-drain recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let lockRoot = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p127b-drain-recovery-");
    db = createDb(tempDb.connectionString);
    lockRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "p127b-qa-lock-")));
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_LOCK_ROOT", lockRoot);
    vi.stubEnv("PAPERCLIP_QA_FILE_OWNER_PYTHON", PYTHON!);
    await db.insert(instanceSettings).values({
      singletonKey: "default", general: {}, experimental: { enableHeartbeatFinalizationV1: true },
    } as never);
  });
  afterAll(async () => {
    tempDb = null;
    vi.unstubAllEnvs();
    if (lockRoot) await rm(lockRoot, { recursive: true, force: true });
  });

  async function seedDeadProducerRun(processPid: number | null) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const produceStepRunId = randomUUID();
    const qaStepRunId = randomUUID();
    const produceIssueId = randomUUID();
    const qaIssueId = randomUUID();
    const wakeId = randomUUID();
    const runId = randomUUID();
    const productId = randomUUID();
    const runtimeId = randomUUID();
    const stale = new Date(Date.now() - 10 * 60_000);
    const requestedAt = new Date(stale.getTime() - 2_000);
    const startedAt = new Date(stale.getTime() + 1_000);
    const finishedAt = new Date(stale.getTime() + 2_000);
    const file = `/tmp/p127b-${runId}.md`;
    const beforeText = "flawed";
    const afterText = "polished";
    const items = [{ op: "string_replace" as const, file, find: beforeText, replace: afterText }];

    await db.insert(companies).values({ id: companyId, name: `P127B ${companyId.slice(0, 8)}`, status: "active", issuePrefix: `P${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Producer", status: "active", adapterType: "process",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Drain recovery", status: "active" });
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId, name: "QA remediation workflow", stepsJson: [{ id: "produce" }, { id: "qa-check" }],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId, companyId, missionId, status: "running", triggeredBy: "test", dispatchAuthorityVersion: 1,
    });
    await db.insert(issues).values([
      { id: produceIssueId, companyId, missionId, title: "Produce", status: "done", originKind: "workflow_execution", originRunId: workflowRunId },
      { id: qaIssueId, companyId, missionId, title: "QA", status: "in_progress", originKind: "workflow_execution", originRunId: workflowRunId },
    ]);
    await db.insert(workflowStepRuns).values([
      { id: produceStepRunId, workflowRunId, stepId: "produce", issueId: produceIssueId, status: "completed", executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} },
      { id: qaStepRunId, workflowRunId, stepId: "qa-check", issueId: qaIssueId, status: "running", executionGeneration: 0, retryCount: 0, iterationIndex: 0, metadata: {} },
    ]);
    await db.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId, source: "automation", triggerDetail: "workflow_step", reason: "workflow_step_runnable",
      status: "completed", runId, issueId: produceIssueId, missionId, workflowRunId, workflowStepRunId: produceStepRunId,
      workflowExecutionGeneration: 0, requestKind: "workflow_step_dispatch", requestedByActorType: "system",
      requestedAt, claimedAt: startedAt, finishedAt,
      payload: {
        [WORKFLOW_ATTEMPT_PROOF_KEY]: {
          schemaVersion: 1, companyId, missionId, workflowRunId, stepRunId: produceStepRunId,
          executionGeneration: 0, retryCount: 0, iterationIndex: 0, agentId, issueId: produceIssueId,
          wakeupRequestId: wakeId, parentHeartbeatRunId: null,
        },
      },
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, issueId: produceIssueId, invocationSource: "assignment", status: "succeeded",
      startedAt, finishedAt, updatedAt: finishedAt, wakeupRequestId: wakeId, workflowStepRunId: produceStepRunId,
      workflowExecutionGeneration: 0, executionScopeKind: "workflow_step", executionEpoch: 0, executionToken: randomUUID(),
      executorOwnerId: "p127b-owner", executorOwnerLeaseEpoch: 1, executorOwnerLeaseToken: randomUUID(),
      executorOwnerReleasedAt: finishedAt, terminalOutcome: "succeeded", terminalDecisionSource: "adapter_success",
      finalizationVersion: 1, settledAt: null, processPid, processStartedAt: startedAt,
      contextSnapshot: { companyId, missionId, workflowRunId },
    } as never);
    await db.insert(missionAgentRuntimes).values({
      id: runtimeId, companyId, missionId, agentId, adapterType: "process", runtimeKey: `p127b:${missionId}:${agentId}`,
      status: "busy", currentIssueId: produceIssueId, lastRunId: runId, lastRunStatus: "succeeded", startedAt, updatedAt: stale,
    });
    await db.insert(issueWorkProducts).values({
      id: productId, companyId, issueId: produceIssueId, type: "document", provider: "local", title: "report.md",
      status: "active", isPrimary: true, createdByRunId: runId,
      metadata: {
        path: file,
        workflowProducer: {
          schemaVersion: "workflow.work-product-producer.v1", companyId, missionId, workflowRunId,
          stepRunId: produceStepRunId, stepId: "produce", executionGeneration: 0, retryCount: 0,
          iterationIndex: 0, heartbeatRunId: runId,
        },
      },
    });
    const preparation = {
      schemaVersion: "workflow.qa-remediation.prepare.v2" as const,
      preparationId: randomUUID(), companyId, missionId, workflowRunId, dispatchAuthorityVersion: 1,
      producer: { stepRunId: produceStepRunId, stepId: "produce", issueId: produceIssueId, executionGeneration: 0, retryCount: 0, iterationIndex: 0 },
      verdicts: [{
        eventId: randomUUID(), heartbeatRunId: randomUUID(),
        qa: { stepRunId: qaStepRunId, stepId: "qa-check", issueId: qaIssueId, executionGeneration: 0, retryCount: 0, iterationIndex: 0 },
        items, remediationsHash: hashQaCorrectionPayload(items),
      }],
      files: [{
        path: file, beforeSha256: sha256(beforeText), afterSha256: sha256(afterText),
        beforeByteSize: Buffer.byteLength(beforeText), afterByteSize: Buffer.byteLength(afterText),
      }],
      preparedAt: new Date().toISOString(),
    };
    await db.insert(workflowTransitionEvents).values({
      id: preparation.preparationId, companyId, missionId, workflowRunId, workflowStepRunId: produceStepRunId,
      issueId: produceIssueId, executionGeneration: 0, eventType: "qa_remediation_prepared", layer: "workflow_validation",
      idempotencyKey: qaRemediationPreparationKey(preparation), payload: preparation,
    });
    return { companyId, missionId, workflowRunId, produceStepRunId, runId, runtimeId, preparation };
  }

  async function drainEvents(runId: string) {
    return db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.heartbeatRunId, runId), eq(workflowTransitionEvents.eventType, HEARTBEAT_ACTUAL_DRAIN_EVENT_TYPE),
    ));
  }

  it("reaps the dead terminal backing run, settles it, backfills canonical drain evidence, and permits cancellation", async () => {
    const fixture = await seedDeadProducerRun(DEAD_PID);
    const now = new Date();
    const reaped = await reapStaleBusyMissionRuntimes(db, { now, graceMs: 0 });
    expect(reaped.reaped.map((row) => row.runtimeId)).toContain(fixture.runtimeId);
    const runtime = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.lastRunId, fixture.runId)).then((rows) => rows[0]!);
    expect(runtime.status).toBe("idle");

    const processed = await recoverTerminalUnsettledRuns(db, now, 0);
    expect(processed).toBeGreaterThanOrEqual(1);
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId)).then((rows) => rows[0]!);
    expect(run.settledAt).not.toBeNull();
    const events = await drainEvents(fixture.runId);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({
      schemaVersion: "workflow.heartbeat-actual-drain.v1",
      actual: { outcome: "fulfilled" },
      cleanup: {
        runtimeServicesRelease: { called: true, succeeded: true },
        heartbeatSettlement: { called: true, succeeded: true },
        resources: { workspaceOperationsSettled: true, runtimeServicesStopped: true, missionRuntimeIdle: true },
      },
    });

    const preparation = parseQaRemediationPreparation(fixture.preparation);
    const producerStep = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, fixture.produceStepRunId)).then((rows) => rows[0]!);
    expect((await readQaRemediationActualDrain(db, preparation, producerStep)).kind).toBe("proven");
    await expect(cancelWorkflowRunWithCleanup(db, fixture.workflowRunId, fixture.companyId)).resolves.toBe(true);
    const workflowRun = await db.select().from(workflowRuns).where(eq(workflowRuns.id, fixture.workflowRunId)).then((rows) => rows[0]!);
    expect(workflowRun.status).toBe("cancelled");
  });

  it.each([
    ["null pid", null],
    ["live pid", process.pid],
  ])("fail-closed for %s: no dead-PID reap, settlement, drain backfill, or cancellation", async (_label, processPid) => {
    const fixture = await seedDeadProducerRun(processPid);
    const now = new Date();
    const reaped = await reapStaleBusyMissionRuntimes(db, { now, graceMs: 0 });
    expect(reaped.reaped.map((row) => row.runtimeId)).not.toContain(fixture.runtimeId);
    await recoverTerminalUnsettledRuns(db, now, 0);

    const runtime = await db.select().from(missionAgentRuntimes).where(eq(missionAgentRuntimes.lastRunId, fixture.runId)).then((rows) => rows[0]!);
    expect(runtime.status).toBe("busy");
    const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, fixture.runId)).then((rows) => rows[0]!);
    expect(run.settledAt).toBeNull();
    expect(await drainEvents(fixture.runId)).toHaveLength(0);
    await expect(cancelWorkflowRunWithCleanup(db, fixture.workflowRunId, fixture.companyId)).rejects.toMatchObject({
      reason: "cancel_actual_drain_unproven",
    });
    const workflowRun = await db.select().from(workflowRuns).where(eq(workflowRuns.id, fixture.workflowRunId)).then((rows) => rows[0]!);
    expect(workflowRun.status).toBe("running");
  });
});
