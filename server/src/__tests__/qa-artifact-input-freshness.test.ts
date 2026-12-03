import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  issueWorkProducts, workflowDefinitions, workflowStepOutputBindings, workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { database, fixture } from "./helpers/qa-receipt-fixture.js";
import { digest } from "../services/workflow/artifact-files.js";
import { freezeArtifactAttempt, type FrozenArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { prepareQaArtifactRequest } from "../services/workflow/qa-artifact-request.js";
import { resolveWorkflowToolStepArgs } from "../services/workflow/tool-step-args.js";
import { applyBackEdgeReworkPass } from "../services/workflow/control-flow/loop-driver.js";
import { workProductService } from "../services/work-products.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ProductRow = typeof issueWorkProducts.$inferSelect;
const rec = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const qaDefinition = {
  id: "qa", name: "QA", type: "tool", agentId: "", dependencies: ["write"], toolNames: ["local-qa"],
  workProductSelectors: { write: { type: "document", title: "content.json" } },
  toolArtifactContract: { schemaVersion: "manual-onboarding.qa.v1", role: "qa", inputStepId: "write" },
};
const contentObject = (title: string) => ({ title, summary: "Summary", tags: ["tag1", "tag2", "tag3"],
  blocks: [{ type: "image", assetFile: "hero.png", alt: "Hero" }] });

async function productRow(f: Fixture): Promise<ProductRow> {
  const [row] = await database().select().from(issueWorkProducts).where(and(
    eq(issueWorkProducts.companyId, f.companyId), eq(issueWorkProducts.title, "content.json"),
    eq(issueWorkProducts.type, "document"), eq(issueWorkProducts.status, "active")))
    .orderBy(issueWorkProducts.createdAt);
  if (!row) throw new Error("fixture product missing");
  return row;
}
async function qaRow(f: Fixture) {
  const [row] = await database().select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.qaId));
  if (!row) throw new Error("qa row missing");
  return row;
}
async function prepare(f: Fixture, requestId: string, frozen?: FrozenArtifactAttempt | null, contentPath = f.content) {
  const row = await qaRow(f);
  return prepareQaArtifactRequest({ db: database(), companyId: f.companyId, workflowRunId: f.runId,
    stepRunId: f.qaId, stepId: "qa", requestId,
    parameters: { content: contentPath, assetsDir: f.assetsDir, section: "tech-blog" },
    artifactExecution: frozen === undefined ? row.metadata.artifactExecution as FrozenArtifactAttempt : frozen });
}
async function prepareNew(f: Fixture) {
  return prepare(f, f.requestId);
}
async function markQueued(f: Fixture, requestId = f.requestId) {
  const row = await qaRow(f), metadata = { ...row.metadata,
    toolInvocation: { requestId, toolName: "local-qa", args: {}, queuedAt: new Date().toISOString() },
    toolQueue: { status: "queued", queuedAt: new Date().toISOString() } };
  await database().update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, f.qaId));
}
async function writeContent(f: Fixture, title: string) {
  await writeFile(f.content, JSON.stringify(contentObject(title)));
  return digest(await readFile(f.content));
}
async function restamp(f: Fixture, title: string) {
  const before = await productRow(f), sha256 = await writeContent(f, title);
  const heartbeatRunId = rec(before.metadata?.workflowProducer).heartbeatRunId;
  if (typeof heartbeatRunId !== "string") throw new Error("producer heartbeat missing");
  await workProductService(database()).restampProducer(before.id, heartbeatRunId, { path: f.content });
  const [after] = await database().select().from(issueWorkProducts).where(eq(issueWorkProducts.id, before.id));
  return { before, after: after!, sha256 };
}
async function requeue(f: Fixture, requestId: string, metadata: Record<string, unknown> = {}) {
  const frozen = freezeArtifactAttempt({ adapterConfig: f.adapterConfig, step: qaDefinition,
    executionGeneration: 2, requestId });
  if (!frozen) throw new Error("frozen artifact execution required");
  await database().update(workflowStepRuns).set({ status: "running", startedAt: new Date(), completedAt: null,
    lastDispatchRequestId: requestId, lastDispatchAcceptedAt: null, lastDispatchErrorAt: null,
    lastDispatchErrorSummary: null, metadata: { artifactExecution: frozen, ...metadata,
      toolInvocation: { requestId, toolName: "local-qa", args: {}, queuedAt: new Date().toISOString() },
      toolQueue: { status: "queued", queuedAt: new Date().toISOString() } } })
    .where(eq(workflowStepRuns.id, f.qaId));
  return frozen;
}
async function bindings(f: Fixture) {
  return database().select().from(workflowStepOutputBindings).where(and(
    eq(workflowStepOutputBindings.workflowRunId, f.runId), eq(workflowStepOutputBindings.consumerStepRunId, f.qaId)));
}
async function supersessionEvents(f: Fixture) {
  return database().select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.workflowRunId, f.runId), eq(workflowTransitionEvents.workflowStepRunId, f.qaId),
    eq(workflowTransitionEvents.eventType, "qa_artifact_input_superseded")));
}
async function resolveArgs(f: Fixture) {
  const step = { ...qaDefinition, toolArgs: { content: "{$steps.write.workProductPath}" } };
  return resolveWorkflowToolStepArgs({ db: database(), run: { id: f.runId, companyId: f.companyId },
    consumerStepRunId: f.qaId, step, workflowSteps: [
      { id: "write", name: "Write", agentId: randomUUID(), dependencies: [] }, step ] });
}
async function preparedFixture() {
  const f = await fixture(), prepared = await prepareNew(f);
  await markQueued(f);
  return { f, prepared, d1: prepared.snapshot.input.sha256 };
}

describe("qa artifact input freshness", () => {
  it("same-path restamp supersedes a queued frozen QA input and reprepares fresh bytes", async () => {
    const { f, d1 } = await preparedFixture();
    const product = await productRow(f);
    const stamped = await restamp(f, "D2 same path");
    expect(stamped.sha256).not.toBe(d1);
    const reset = await qaRow(f), metadata = rec(reset.metadata);
    expect(reset.status).toBe("pending");
    expect(reset.lastDispatchRequestId).toBeNull();
    for (const key of ["toolInvocation", "toolResult", "toolQueue", "artifactExecution", "toolArtifactRequest", "toolArtifactReceipt"])
      expect(metadata[key]).toBeUndefined();
    expect(rec(metadata.qaArtifactInputSuperseded).newWorkProductId).toBe(product.id);
    expect(await bindings(f)).toHaveLength(1);
    const events = await supersessionEvents(f);
    expect(events).toHaveLength(1);
    expect(events[0]!.layer).toBe("workflow_validation");
    const requestId = `${f.runId}:qa:2`, frozen = await requeue(f, requestId);
    const fresh = await prepare(f, requestId, frozen);
    expect(fresh.snapshot.input.sha256).toBe(stamped.sha256);
    expect(fresh.snapshot.input.byteSize).toBe((await readFile(f.content)).length);
    expect(fresh.snapshot.input.workProductId).toBe(product.id);
  });

  it("deferred-before-start re-execution replaces the unconsumed stored input", async () => {
    const { f, prepared, d1 } = await preparedFixture();
    const stamped = await restamp(f, "D2 deferred");
    const frozen = freezeArtifactAttempt({ adapterConfig: f.adapterConfig, step: qaDefinition,
      executionGeneration: 2, requestId: f.requestId });
    await database().update(workflowStepRuns).set({ status: "running", lastDispatchRequestId: f.requestId,
      metadata: { artifactExecution: frozen, toolArtifactRequest: prepared.snapshot,
        toolInvocation: { requestId: f.requestId, toolName: "local-qa", args: {} },
        toolQueue: { status: "queued" } } }).where(eq(workflowStepRuns.id, f.qaId));
    const replaced = await prepare(f, f.requestId, frozen);
    expect(replaced.snapshot.input.sha256).toBe(stamped.sha256);
    expect(replaced.snapshot.input.sha256).not.toBe(d1);
    expect(replaced.snapshot.requestId).toBe(f.requestId);
    expect(replaced.snapshot.executionGeneration).toBe(prepared.snapshot.executionGeneration);
    expect(replaced.snapshot.retryCount).toBe(prepared.snapshot.retryCount);
    expect(replaced.snapshot.iterationIndex).toBe(prepared.snapshot.iterationIndex);
    const stored = rec((await qaRow(f)).metadata.toolArtifactRequest);
    expect(rec(stored.input).sha256).toBe(stamped.sha256);
  });

  it("archives an unconsumed correction input and removes only its live binding", async () => {
    const { f, prepared, d1 } = await preparedFixture();
    const original = await productRow(f), correctionId = randomUUID(), appliedEventId = randomUUID(), revisionId = randomUUID();
    const mainBytes = await readFile(f.content), zero = "0".repeat(64);
    const revision = { revisionId, sourceProductId: original.id, workProductId: correctionId,
      root: path.dirname(f.content), mainRelativePath: "content.json", bundleManifestRelativePath: null,
      assetsRelativeRoot: null, files: [{ role: "main", relativePath: "content.json", sha256: digest(mainBytes),
        byteSize: mainBytes.length, beforeSha256: zero }] };
    await database().insert(workflowTransitionEvents).values({ id: appliedEventId, companyId: f.companyId,
      missionId: f.missionId, workflowRunId: f.runId, workflowStepRunId: f.qaId, eventType: "qa_remediation_applied",
      layer: "workflow_validation", payload: { schemaVersion: "workflow.qa-correction.applied.v1", correctionId: randomUUID(),
        preparationEventId: randomUUID(), preparationHash: zero, sourceMeasuredEventId: randomUUID(), sourceMeasuredHash: zero,
        revisions: [revision], bindingChanges: [], qualityUseEvidenceRefId: null, followupEventIds: [randomUUID()],
        appliedAt: new Date().toISOString() } });
    await database().insert(issueWorkProducts).values({ id: correctionId, companyId: f.companyId, issueId: original.issueId,
      provider: "local_file", type: "document", title: "content.json", status: "active", isPrimary: false,
      metadata: { path: f.content, qaCorrection: { schemaVersion: "workflow.qa-correction.product.v1",
        appliedEventId, revisionId } } });
    const pin = (await bindings(f))[0]!, request = rec(prepared.snapshot);
    await database().update(workflowStepOutputBindings).set({ workProductId: correctionId })
      .where(eq(workflowStepOutputBindings.id, pin.id));
    await database().update(workflowStepRuns).set({ metadata: { ...(await qaRow(f)).metadata,
      toolArtifactRequest: { ...request, input: { ...rec(request.input), workProductId: correctionId },
        qaCorrectionFollowup: { companyId: f.companyId, workflowRunId: f.runId, appliedEventId, requestId: randomUUID() } } } })
      .where(eq(workflowStepRuns.id, f.qaId));
    await restamp(f, "D2 correction source");
    const [correction] = await database().select().from(issueWorkProducts).where(eq(issueWorkProducts.id, correctionId));
    expect(correction!.status).toBe("archived");
    expect(await bindings(f)).toHaveLength(0);
    expect((await qaRow(f)).status).toBe("pending");
    const [history] = await database().select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, appliedEventId));
    expect(rec(rec(history!.payload).revisions)).toEqual({});
    expect((history!.payload.revisions as unknown[])[0]).toMatchObject({ workProductId: correctionId, sourceProductId: original.id });
    expect((await supersessionEvents(f))[0]!.payload).toMatchObject({ archivedCorrectionProductId: correctionId, priorSha256: d1 });
  });

  it("never mutates claimed, consumption-proved, or receipt-bearing rows", async () => {
    for (const variant of ["accepted", "proof", "receipt"] as const) {
      const { f } = await preparedFixture();
      const before = await qaRow(f), metadata = { ...before.metadata };
      if (variant === "accepted") await database().update(workflowStepRuns).set({ lastDispatchAcceptedAt: new Date() })
        .where(eq(workflowStepRuns.id, f.qaId));
      if (variant === "proof") {
        const request = rec(metadata.toolArtifactRequest);
        metadata.toolArtifactRequest = { ...request, qaCorrectionFollowup: { companyId: f.companyId,
          workflowRunId: f.runId, appliedEventId: randomUUID(), requestId: f.requestId } };
        await database().update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, f.qaId));
        await database().insert(workflowTransitionEvents).values({ companyId: f.companyId, missionId: f.missionId,
          workflowRunId: f.runId, workflowStepRunId: f.qaId, eventType: "qa_correction_tool_consumption_proof",
          layer: "workflow_validation", payload: { ref: { requestId: f.requestId }, request: { requestId: f.requestId } } });
      }
      if (variant === "receipt") {
        metadata.toolArtifactReceipt = { requestId: f.requestId };
        await database().update(workflowStepRuns).set({ metadata }).where(eq(workflowStepRuns.id, f.qaId));
      }
      const rowBefore = await qaRow(f), pinsBefore = await bindings(f), productBefore = await productRow(f);
      await restamp(f, `D2 ${variant}`);
      const rowAfter = await qaRow(f);
      expect(rowAfter.status).toBe(rowBefore.status);
      expect(rowAfter.metadata).toEqual(rowBefore.metadata);
      expect(rowAfter.lastDispatchRequestId).toBe(rowBefore.lastDispatchRequestId);
      expect(await bindings(f)).toEqual(pinsBefore);
      expect((await database().select().from(issueWorkProducts).where(eq(issueWorkProducts.id, productBefore.id)))[0]!.status).toBe("active");
      expect(await supersessionEvents(f)).toHaveLength(0);
    }
  });

  it("distinct-row revision fails closed under ambiguity and repins when exactly one candidate remains", async () => {
    const { f } = await preparedFixture();
    const oldProduct = await productRow(f), revisionPath = path.join(path.dirname(f.content), "revision-content.json");
    await writeFile(revisionPath, JSON.stringify(contentObject("D2 distinct")));
    const heartbeatRunId = rec(oldProduct.metadata?.workflowProducer).heartbeatRunId as string;
    const created = await workProductService(database()).createForIssue(oldProduct.issueId, f.companyId,
      { provider: "local_file", type: "document", title: "content.json", status: "active", isPrimary: false,
        createdByRunId: heartbeatRunId, metadata: { path: revisionPath } });
    expect(created).toBeTruthy();
    expect((await qaRow(f)).status).toBe("pending");
    expect(await bindings(f)).toHaveLength(0);
    const requestId = `${f.runId}:qa:distinct`, frozen = await requeue(f, requestId);
    await expect(resolveArgs(f)).rejects.toThrow(/workproduct_selector_not_exactly_one|active local workProduct/);
    await database().update(issueWorkProducts).set({ status: "archived" }).where(eq(issueWorkProducts.id, oldProduct.id));
    const resolved = await resolveArgs(f) as { content?: unknown };
    expect(resolved.content).toBe(revisionPath);
    const fresh = await prepare(f, requestId, frozen, revisionPath);
    expect(fresh.snapshot.input.workProductId).toBe(created!.id);
    expect(fresh.snapshot.input.sha256).toBe(digest(await readFile(revisionPath)));
  });

  it("concurrent preparation either replaces atomically or fails the existing stale guard", async () => {
    const { f, d1 } = await preparedFixture();
    const product = await productRow(f), heartbeatRunId = rec(product.metadata?.workflowProducer).heartbeatRunId as string;
    await writeContent(f, "D2 concurrent");
    const [preparation, restamped] = await Promise.allSettled([
      prepareNew(f), workProductService(database()).restampProducer(product.id, heartbeatRunId, { path: f.content }) ]);
    expect(restamped.status).toBe("fulfilled");
    const row = await qaRow(f), request = rec(rec(row.metadata).toolArtifactRequest);
    if (preparation.status === "fulfilled") {
      expect([d1, rec(request.input).sha256]).toContain(rec(preparation.value.snapshot.input).sha256);
      if (row.status === "pending") expect(row.lastDispatchRequestId).toBeNull();
    } else expect(String(preparation.reason)).toMatch(/qa_artifact_request_(stale|conflict)|workproduct_selector_checkpoint_adoption_bytes_mismatch/);
    const events = await supersessionEvents(f);
    expect(events.length).toBeLessThanOrEqual(1);
  });

  it("mechanical rework feedback carries input digest as evidence only", async () => {
    const f = await fixture(), product = await productRow(f), bytes = await readFile(f.content);
    const sha256 = digest(bytes), now = new Date();
    const [producer] = await database().select().from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, f.runId), eq(workflowStepRuns.stepId, "write")));
    const steps = [{ id: "write", name: "Write", agentId: randomUUID(), dependencies: [], conditionalDependencies: [
      { stepId: "qa", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 }] }, { ...qaDefinition }];
    await database().update(workflowDefinitions).set({ stepsJson: steps }).where(eq(workflowDefinitions.companyId, f.companyId));
    await database().update(workflowStepRuns).set({ status: "completed", completedAt: new Date(now.getTime() - 1000) })
      .where(eq(workflowStepRuns.id, producer!.id));
    await database().update(workflowStepRuns).set({ status: "failed", completedAt: now, lastDispatchErrorAt: now,
      lastDispatchErrorSummary: "qa_artifact_verdict_failed", metadata: { toolResult: { success: false, data: {
        checks: [{ id: "fixture", ok: false, detail: "stale bytes" }],
        inputDigest: { sha256, mode: "content", workProductId: product.id, byteSize: bytes.length } } },
        toolArtifactReceipt: { input: { sha256, workProductId: product.id, byteSize: bytes.length } } } })
      .where(eq(workflowStepRuns.id, f.qaId));
    const stepRuns = await database().select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, f.runId));
    const result = await applyBackEdgeReworkPass({ db: database(), run: { id: f.runId, companyId: f.companyId,
      status: "running", missionId: f.missionId }, steps: steps as never, stepRuns,
      predsByStepId: new Map([["write", { status: "completed", isQaGate: false, verdict: null }],
        ["qa", { status: "failed", isQaGate: true, verdict: "request_changes" }]]) });
    expect(result.reworkedCount).toBe(1);
    const contract = rec(rec(result.stepRuns.find(row => row.stepId === "write")?.metadata).workflowReworkContract);
    const feedback = rec((contract.qaFeedbacks as unknown[])[0]).feedback;
    const line = `Input digest: sha256=${sha256} mode=content workProduct=${product.id} bytes=${bytes.length}`;
    expect(feedback).toContain(line);
    expect(contract).not.toHaveProperty("inputDigest");
    const tampered = String(feedback).replace(sha256, "0".repeat(64));
    const rerun = await applyBackEdgeReworkPass({ db: database(), run: { id: f.runId, companyId: f.companyId,
      status: "running", missionId: f.missionId }, steps: steps as never, stepRuns: result.stepRuns,
      predsByStepId: new Map([["write", { status: "pending", isQaGate: false, verdict: null }],
        ["qa", { status: "pending", isQaGate: true, verdict: null }]]) });
    expect(tampered).not.toBe(feedback);
    expect(rerun.reworkedCount).toBe(0);
  });
});
