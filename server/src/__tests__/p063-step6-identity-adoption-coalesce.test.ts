import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, agentWakeupRequests, companies, createDb, heartbeatRuns, instanceSettings,
  issues, issueWorkProducts, missions, workflowDefinitions, workflowRuns, workflowStepRuns, type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { selectCheckpointStepOwnedWorkProduct } from "../services/workflow/checkpoint-artifact-adoption.js";
import { workProductService } from "../services/work-products.js";
import { autoResealStaleProducerWorkProductsOnDone } from "../services/work-products/auto-reseal-on-done.js";
import { mergeCoalescedContextSnapshot } from "../services/heartbeat-wake-context.js";
import { heartbeatService } from "../services/heartbeat.js";
import { claimHeartbeatWithRecoveryGuard } from "../services/heartbeat-recovery-guard.js";
import { createReplacementRootNotifications } from "../services/issue-assignment-wakeup.js";
import { withQaCorrectionExecutionRoot } from "../services/workflow/control-flow/qa-correction-claim-root.js";

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: vi.fn() }),
  runningProcesses: new Map(),
}));

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root = "";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const selector = { type: "artifact", title: "content.json" };

beforeAll(async () => {
  embedded = await startEmbeddedPostgresTestDatabase("p063-step6-");
  db = createDb(embedded.connectionString);
  await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
  root = await mkdtemp(path.join(os.tmpdir(), "p063-step6-"));
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await embedded?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
});

async function seedWorkflow(gen = 0) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  const runId = randomUUID(), issueId = randomUUID(), qaIssueId = randomUUID(), stepRunId = randomUUID(), qaStepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P063 Co", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
  await db.insert(agents).values({ id: agentId, companyId, name: "P063 Agent", status: "active", role: "engineer",
    adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { maxConcurrentRuns: 2 } } });
  await db.insert(missions).values({ id: missionId, companyId, title: "P063 Mission", ownerAgentId: agentId, status: "active" });
  const stepsJson = [
    { id: "build", name: "Build", type: "agent", agentId, dependencies: [] },
    { id: "qa", name: "QA", type: "tool", dependencies: ["build"], workProductSelectors: { build: selector } },
  ];
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "p063-wf", stepsJson });
  await db.insert(workflowRuns).values({ id: runId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId });
  await db.insert(issues).values([
    { id: issueId, companyId, missionId, assigneeAgentId: agentId, title: "Build", status: "in_progress" },
    { id: qaIssueId, companyId, missionId, assigneeAgentId: agentId, title: "QA", status: "todo" },
  ]);
  await db.insert(workflowStepRuns).values([
    { id: stepRunId, workflowRunId: runId, stepId: "build", issueId, status: "completed", executionGeneration: gen, retryCount: 0, iterationIndex: 0 },
    { id: qaStepRunId, workflowRunId: runId, stepId: "qa", issueId: qaIssueId, status: "pending", executionGeneration: gen, retryCount: 0, iterationIndex: 0 },
  ]);
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
  const hb0 = randomUUID();
  await admittedProducer(db, { companyId, agentId, issueId, stepRunId, heartbeatId: hb0 });
  const file = path.join(root, `${randomUUID()}-content.json`);
  const bytes0 = Buffer.from(JSON.stringify({ v: 0, pad: "a".repeat(256) }));
  await writeFile(file, bytes0);
  const created = await workProductService(db).createForIssue(issueId, companyId, {
    type: "artifact", provider: "local_file", title: "content.json", status: "active", createdByRunId: hb0, metadata: { path: file },
  });
  const select = async () => {
    const [step] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return selectCheckpointStepOwnedWorkProduct(db, { scope: { companyId, workflowRunId: runId, stepId: "build", selector },
      run: { ...run!, missionId }, step: step! });
  };
  const productRow = async () => (await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, created!.id)))[0]!;
  return { companyId, agentId, missionId, runId, issueId, stepRunId, hb0, file, bytes0, productId: created!.id, select, productRow };
}

describe("P0-63 Step 6 adoption retirement, monotonic reuse & wake coalescing isolation", () => {
  it("Incident 1: restampProducer retires stale checkpointArtifactAdoption and re-adopts gen-1 bytes cleanly", async () => {
    const w = await seedWorkflow(0);
    await w.select();
    const adopted0 = (await w.productRow()).metadata?.checkpointArtifactAdoption as Record<string, unknown>;
    expect(adopted0).toMatchObject({ executionGeneration: 0, adoptingExecutionGeneration: 0, sha256: sha(w.bytes0), byteSize: w.bytes0.length });

    await db.update(workflowStepRuns).set({ executionGeneration: 1, iterationIndex: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    const hb1 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, stepRunId: w.stepRunId, heartbeatId: hb1, status: "running" });
    const bytes1 = Buffer.from(JSON.stringify({ v: 1, pad: "b".repeat(512) }));
    await writeFile(w.file, bytes1);
    await workProductService(db).restampProducer(w.productId, hb1, { path: w.file });

    const afterRestamp = await w.productRow();
    expect(afterRestamp.metadata?.checkpointArtifactAdoption).toBeUndefined();
    const selected1 = await w.select();
    expect(selected1.producer).toMatchObject({ executionGeneration: 1, iterationIndex: 1, sha256: sha(bytes1), byteSize: bytes1.length });
    const afterSelect = await w.productRow();
    expect(afterSelect.metadata?.checkpointArtifactAdoption).toMatchObject({
      executionGeneration: 1, iterationIndex: 1, adoptingExecutionGeneration: 1,
      sha256: sha(bytes1), byteSize: bytes1.length, artifactUpdatedAt: afterSelect.updatedAt.toISOString(),
    });
  });

  it("Incident 1b: autoReseal retires stale adoption and update() blocks caller forgery or deletion", async () => {
    const w = await seedWorkflow(0);
    await w.select();
    await db.update(workflowStepRuns).set({ executionGeneration: 1, iterationIndex: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    const hb1 = randomUUID();
    await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, stepRunId: w.stepRunId, heartbeatId: hb1, status: "running" });
    const bytes1 = Buffer.from(JSON.stringify({ v: 1, autoReseal: true }));
    await writeFile(w.file, bytes1);

    const resealed = await autoResealStaleProducerWorkProductsOnDone(db, { companyId: w.companyId, issueId: w.issueId, heartbeatRunId: hb1 });
    expect(resealed).toMatchObject({ resealed: 1, productIds: [w.productId] });
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toBeUndefined();

    await w.select();
    const originalAdoption = (await w.productRow()).metadata?.checkpointArtifactAdoption;
    expect(originalAdoption).toBeDefined();

    await workProductService(db).update(w.productId, {
      metadata: { path: w.file, note: "patched", checkpointArtifactAdoption: { forged: true } },
    });
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toEqual(originalAdoption);

    await workProductService(db).update(w.productId, { metadata: { path: w.file, note: "stripped" } });
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toEqual(originalAdoption);
  });

  it("Incident 2: unmodified gen-0 artifact adopted in gen 0 is idempotently reused in gen 1", async () => {
    const w = await seedWorkflow(0);
    await w.select();
    const firstAdoption = (await w.productRow()).metadata?.checkpointArtifactAdoption;
    expect(firstAdoption).toMatchObject({ executionGeneration: 0, adoptingExecutionGeneration: 0 });

    await db.update(workflowStepRuns).set({ executionGeneration: 1, iterationIndex: 1 }).where(eq(workflowStepRuns.id, w.stepRunId));
    const selected1 = await w.select();
    expect(selected1.product.id).toBe(w.productId);
    expect(selected1.producer).toMatchObject({ executionGeneration: 0, iterationIndex: 0, sha256: sha(w.bytes0) });
    expect((await w.productRow()).metadata?.checkpointArtifactAdoption).toEqual(firstAdoption);
  });

  it("Incident 2 negative fences: rejects future/backward adoptingExecutionGeneration and tampered bytes", async () => {
    const future = await seedWorkflow(0);
    await future.select();
    await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, future.stepRunId));
    const futureMeta = (await future.productRow()).metadata!;
    await db.update(issueWorkProducts).set({
      metadata: { ...futureMeta, checkpointArtifactAdoption: { ...(futureMeta.checkpointArtifactAdoption as object), adoptingExecutionGeneration: 2 } },
    }).where(eq(issueWorkProducts.id, future.productId));
    await expect(future.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_identity_mismatch");

    const backward = await seedWorkflow(1);
    await backward.select();
    const backMeta = (await backward.productRow()).metadata!;
    await db.update(issueWorkProducts).set({
      metadata: { ...backMeta, checkpointArtifactAdoption: { ...(backMeta.checkpointArtifactAdoption as object), adoptingExecutionGeneration: 0 } },
    }).where(eq(issueWorkProducts.id, backward.productId));
    await expect(backward.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_identity_mismatch");

    const tampered = await seedWorkflow(0);
    await tampered.select();
    await writeFile(tampered.file, Buffer.from("tampered-after-adoption"));
    await expect(tampered.select()).rejects.toThrow("workproduct_selector_checkpoint_adoption_bytes_mismatch");
  });

  it("Incident 3: coalesced mission_terminal_run_closeout does not poison claimed mission_owner_periodic_review", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID();
    const wfDefId = randomUUID(), wfRunId = randomUUID(), wakeId = randomUUID(), hbId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "P063 Wake", issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Tech Research Agent", status: "active",
      adapterType: "codex_local", adapterConfig: { cwd: root }, runtimeConfig: { heartbeat: { enabled: true, wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(missions).values({ id: missionId, companyId, title: "Oversight Mission", ownerAgentId: agentId, status: "active" });
    await db.insert(workflowDefinitions).values({ id: wfDefId, companyId, name: "oversight-wf", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: wfRunId, companyId, missionId, workflowId: wfDefId, status: "failed", input: {}, triggeredBy: agentId });
    await db.insert(issues).values({ id: issueId, companyId, missionId, assigneeAgentId: agentId,
      title: "[OVERSIGHT] service-onboarding", status: "in_progress", originKind: "mission_main_executor_oversight" });
    await db.insert(agentWakeupRequests).values({
      id: wakeId, companyId, agentId, issueId, missionId, source: "automation", triggerDetail: "system",
      reason: "mission_owner_periodic_review", requestKind: "mission_owner_periodic_review", status: "queued",
      workflowRunId: null, workflowStepRunId: null, workflowExecutionGeneration: null, payload: { issueId, missionId },
    });
    const [queued] = await db.insert(heartbeatRuns).values({
      id: hbId, companyId, agentId, issueId, invocationSource: "automation", triggerDetail: "system", status: "queued",
      wakeupRequestId: wakeId, contextSnapshot: {
        source: "mission_owner_periodic_review", wakeReason: "mission_owner_periodic_review",
        wakeSource: "automation", wakeTriggerDetail: "system", issueId, missionId,
      },
    }).returning();
    await db.update(agentWakeupRequests).set({ runId: queued!.id }).where(eq(agentWakeupRequests.id, wakeId));

    const claimed = await claimHeartbeatWithRecoveryGuard(db, queued!, new Date());
    expect(claimed?.status).toBe("running");
    await db.update(agentWakeupRequests).set({ status: "claimed", claimedAt: new Date() }).where(eq(agentWakeupRequests.id, wakeId));
    await db.update(issues).set({ executionRunId: claimed!.id }).where(eq(issues.id, issueId));

    const wakeResult = await heartbeatService(db).wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "mission_terminal_run_closeout",
      payload: { issueId, missionId, workflowRunId: wfRunId },
      contextSnapshot: { source: "mission_supervision_closeout", wakeReason: "mission_terminal_run_closeout", workflowRunId: wfRunId, issueId, missionId },
    });
    expect(wakeResult?.id).toBe(claimed!.id);
    const [afterCoalesce] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, claimed!.id));
    const snap = afterCoalesce!.contextSnapshot as Record<string, unknown>;
    expect(Object.hasOwn(snap, "workflowRunId")).toBe(false);
    expect(snap).toMatchObject({ source: "mission_owner_periodic_review", wakeReason: "mission_owner_periodic_review", issueId, missionId });

    const sharedAdmission = { ownerRuntime: {} as never, outerNotifications: createReplacementRootNotifications(),
      resolutionMap: new Map<string, unknown>(), bindResolutionMap: () => {}, driftBudget: { corrections: 0 } };
    const startCheck = await withQaCorrectionExecutionRoot(db, afterCoalesce!, {
      phase: "adapter_start", sharedAdmission, admit: async () => {}, work: async (_t, _run, scope) => scope,
    });
    expect(startCheck).toMatchObject({ kind: "performed", value: { kind: "unlinked", missionId } });
  });

  it("Incident 3 reverse, cross-run isolation & manifest compatibility in mergeCoalescedContextSnapshot", () => {
    const runA = randomUUID(), runB = randomUUID(), stepA = randomUUID(), stepB = randomUUID();
    const issueA = randomUUID(), issueB = randomUUID(), missionA = randomUUID(), missionB = randomUUID();

    const reverse = mergeCoalescedContextSnapshot(
      { source: "mission_supervision_closeout", wakeReason: "mission_terminal_run_closeout", workflowRunId: runA, issueId: issueA, missionId: missionA },
      { source: "mission_owner_periodic_review", wakeReason: "mission_owner_periodic_review", issueId: issueB, missionId: missionB },
    );
    expect(reverse).toMatchObject({ workflowRunId: runA, source: "mission_supervision_closeout",
      wakeReason: "mission_terminal_run_closeout", issueId: issueA, missionId: missionA });

    const crossRun = mergeCoalescedContextSnapshot(
      { workflowRunId: runA, workflowStepRunId: stepA, workflowExecutionGeneration: 1, issueId: issueA, missionId: missionA },
      { workflowRunId: runB, workflowStepRunId: stepB, workflowExecutionGeneration: 9, issueId: issueB, missionId: missionB, note: "extra" },
    );
    expect(crossRun).toMatchObject({ workflowRunId: runA, workflowStepRunId: stepA, workflowExecutionGeneration: 1,
      issueId: issueA, missionId: missionA, note: "extra" });

    const compat = mergeCoalescedContextSnapshot(
      { taskKey: "issue:coalesced" },
      { taskKey: "issue:coalesced", note: "coalesced note", wakeSource: "on_demand", wakeTriggerDetail: "manual" },
    );
    expect(compat).toEqual({ taskKey: "issue:coalesced", note: "coalesced note", wakeSource: "on_demand", wakeTriggerDetail: "manual" });
  });
});
