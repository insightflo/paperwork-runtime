import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, issueWorkProducts, missions, toolDefinitions, workflowDefinitions, workflowRuns,
  workflowStepOutputBindings, workflowStepRuns, type Db } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedWorld } from "./helpers/workflow-seed-world.js";
import { legacyHtmlManualContract, legacyHtmlManualPublicationContract } from "./helpers/legacy-html-manual.js";
import { commitBuffers, issueC02, issueNextC02 } from "./helpers/c02-fixture.js";
import { consumptionDeployment, consumptionTool, prepareConsumptionRequest,
  writeConsumptionQaResult } from "./helpers/c02-consumption-fixture.js";
import { digest } from "../services/workflow/artifact-files.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { writeArtifactFile } from "../services/workflow/artifact-writer.js";
import { ensureWorkflowStepRunRecords } from "../services/workflow/workflow-step-materialization.js";
import { prepareQaArtifactRequest } from "../services/workflow/qa-artifact-request.js";
import { verifyQaArtifact } from "../services/workflow/qa-artifact-receipt.js";
import { prepareQaConsumer } from "../services/workflow/qa-artifact-consumer.js";
import { resolveWorkflowToolStepArgs } from "../services/workflow/tool-step-args.js";
import { selectOfficialWorkProduct } from "../services/workflow/workproduct-selector.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
let root: string;
const clients: Db[] = [];
const connect = () => { const c = createDb(temp.connectionString); clients.push(c); return c; };
const owned = () => ({ db, connect, root, close: async () => {} });

async function makeWritable(target: string): Promise<void> {
  const rel = path.relative(root, target);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return;
  const st = await lstat(target);
  if (st.isSymbolicLink()) return;
  await chmod(target, st.isDirectory() ? 0o700 : 0o600);
  if (st.isDirectory()) for (const entry of await readdir(target)) await makeWritable(path.join(target, entry));
}

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("qa-consumer-type-correction-");
  db = connect();
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "qa-consumer-type-correction-")));
}, 60_000);

afterAll(async () => {
  await Promise.allSettled(clients.map(c => c.$client.end({ timeout: 5 })));
  await temp?.cleanup();
  if (root) { await makeWritable(root); await rm(root, { recursive: true, force: true }); }
}, 60_000);

async function materializeRun(runId: string, steps: Array<{ id: string }>) {
  await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, runId));
  const outcome = await ensureWorkflowStepRunRecords(db, {
    runId, steps, buildMetadata: () => ({}), syncControls: async (_db, rows) => rows,
  });
  expect(outcome.kind).toBe("ready");
  return outcome.kind === "ready" ? outcome.rows : [];
}

async function runQaOnStep(input: {
  companyId: string; run: typeof workflowRuns.$inferSelect; qaStep: Record<string, unknown>;
  steps: Record<string, unknown>[]; qaRow: typeof workflowStepRuns.$inferSelect;
  contract: ReturnType<typeof legacyHtmlManualContract>;
}) {
  const requestId = randomUUID();
  const frozen = freezeArtifactAttempt({ adapterConfig: { artifactContract: input.contract },
    step: input.qaStep, executionGeneration: input.qaRow.executionGeneration, requestId });
  await db.update(workflowStepRuns).set({ status: "running", lastDispatchRequestId: requestId,
    metadata: { ...input.qaRow.metadata, artifactExecution: frozen } }).where(eq(workflowStepRuns.id, input.qaRow.id));
  const parameters = await resolveWorkflowToolStepArgs({ db, run: input.run, step: input.qaStep as never,
    workflowSteps: input.steps as never, consumerStepRunId: input.qaRow.id });
  const request = await prepareQaArtifactRequest({ db, companyId: input.companyId, workflowRunId: input.run.id,
    stepRunId: input.qaRow.id, stepId: input.qaRow.stepId, requestId, parameters });
  expect(request).toBeDefined();
  const snapshot = request!.snapshot;
  await writeArtifactFile(snapshot.root, input.contract.resultFileName, Buffer.from(JSON.stringify({
    schemaVersion: "manual-onboarding.qa.v1", command: "qa", mode: "content", section: null, ok: true,
    checks: [{ id: "fixture", ok: true }], checkedAt: new Date().toISOString(),
    artifactPath: path.join(snapshot.outputRoot, input.contract.resultFileName),
    contentSha256: snapshot.input.sha256, assetManifest: [],
  })));
  const { receipt } = await verifyQaArtifact(request!, { id: randomUUID(), name: "qa-double" },
    [{ fileName: "qa-double.mjs", sha256: "a".repeat(64), byteSize: 1 }]);
  await db.update(workflowStepRuns).set({ status: "completed", metadata: {
    artifactExecution: snapshot.artifactExecution, toolArtifactRequest: snapshot, toolArtifactReceipt: receipt } })
    .where(eq(workflowStepRuns.id, input.qaRow.id));
  return { snapshot, receipt };
}

async function createPublishConsumer(input: {
  companyId: string; workflowRunId: string; sourceFile: string; receiptPath: string;
  mode: "content" | "html"; pinnedProductId?: string; referencedStepId?: string;
}) {
  const reqId = `publish-${randomUUID()}`;
  const consumerParams = input.mode === "html" ? { receipt: "evidence", html: "source" } : { receipt: "evidence", content: "source" };
  const contract = { ...legacyHtmlManualPublicationContract("publish.mjs"), consumerParams };
  const [consumer] = await db.insert(workflowStepRuns).values({
    workflowRunId: input.workflowRunId, stepId: "publish", status: "running", lastDispatchRequestId: reqId,
    metadata: { artifactExecution: freezeArtifactAttempt({ adapterConfig: { artifactContract: contract },
      step: {}, executionGeneration: 0, requestId: reqId }) },
  }).returning();
  if (input.pinnedProductId && input.referencedStepId) {
    await db.insert(workflowStepOutputBindings).values({
      companyId: input.companyId, workflowRunId: input.workflowRunId, consumerStepRunId: consumer!.id,
      referencedStepId: input.referencedStepId, workProductId: input.pinnedProductId,
    });
  }
  return {
    db, companyId: input.companyId, workflowRunId: input.workflowRunId, stepRunId: consumer!.id,
    stepId: "publish", requestId: reqId, parameters: { evidence: input.receiptPath, source: input.sourceFile },
  };
}

describe("seeded selectOfficialWorkProduct type compatibility (§3.1)", () => {
  it("supports bidirectional document <-> artifact fallback and rejects unsupported enum types", async () => {
    const fArt = await seedWorld(db, root);
    await db.update(issueWorkProducts).set({ type: "artifact" }).where(eq(issueWorkProducts.id, fArt.product.id));
    const targetArt = await fArt.admit();
    await materializeRun(targetArt.id, fArt.steps);
    const fromDoc = await selectOfficialWorkProduct(db, { companyId: fArt.companyId, workflowRunId: targetArt.id,
      stepId: "write", selector: { type: "document", title: "content.json" } });
    expect(fromDoc.product.id).toBe(fArt.product.id);
    expect(fromDoc.file).toBe(fArt.file);
    await expect(selectOfficialWorkProduct(db, { companyId: fArt.companyId, workflowRunId: targetArt.id,
      stepId: "write", selector: { type: "pull_request", title: "content.json" } }))
      .rejects.toThrow("workflow_seed_selector_not_exactly_one");

    const fDoc = await seedWorld(db, root);
    const targetDoc = await fDoc.admit();
    await materializeRun(targetDoc.id, fDoc.steps);
    const fromArt = await selectOfficialWorkProduct(db, { companyId: fDoc.companyId, workflowRunId: targetDoc.id,
      stepId: "write", selector: { type: "artifact", title: "content.json" } });
    expect(fromArt.product.id).toBe(fDoc.product.id);
    expect(fromArt.file).toBe(fDoc.file);
  });

  it("prefers exact match when both document and artifact exist on a seeded step", async () => {
    const f = await seedWorld(db, root);
    const [orig] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, f.product.id));
    const altId = randomUUID();
    await db.insert(issueWorkProducts).values({ ...orig!, id: altId, type: "artifact", isPrimary: false });
    const target = await f.admit();
    await materializeRun(target.id, f.steps);

    const exactDoc = await selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: target.id,
      stepId: "write", selector: { type: "document", title: "content.json" } });
    expect(exactDoc.product.id).toBe(f.product.id);
    const exactArt = await selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: target.id,
      stepId: "write", selector: { type: "artifact", title: "content.json" } });
    expect(exactArt.product.id).toBe(altId);
    await expect(selectOfficialWorkProduct(db, { companyId: f.companyId, workflowRunId: target.id,
      stepId: "write", selector: { type: "pull_request", title: "content.json" } }))
      .rejects.toThrow("workflow_seed_selector_not_exactly_one");
  });
});

describe("seeded type=artifact product consumed via prepareQaConsumer (§3.2)", () => {
  it("delivers verified bytes for both same-run fresh QA and cross-run reused publish", async () => {
    // (a) Same-run fresh QA over seeded type=artifact step
    const f = await seedWorld(db, root);
    await db.update(issueWorkProducts).set({ type: "artifact" }).where(eq(issueWorkProducts.id, f.product.id));
    const contract = legacyHtmlManualContract("check.mjs");
    await db.insert(toolDefinitions).values({ companyId: f.companyId, name: "qa-check", adapterType: "builtin",
      adapterConfig: { artifactContract: contract } });
    const qaStep = { ...f.steps[1], workProductSelectors: { write: { type: "document", title: "content.json" } },
      toolArtifactContract: { schemaVersion: contract.resultSchemaVersion, role: "qa", inputStepId: "write" },
      toolArgs: { content: "{$steps.write.workProductPath}", assetsDir: "{$steps.write.siblingAssetsDir}" } };
    const steps = [f.steps[0], qaStep];
    await db.update(workflowDefinitions).set({ stepsJson: steps }).where(eq(workflowDefinitions.id, f.definition.id));
    const target = await f.admit();
    const rows = await materializeRun(target.id, steps);
    const useRow = rows.find(r => r.stepId === "use");
    await mkdir(path.join(root, "missions", f.revision.id), { recursive: true });
    const freshQa = await runQaOnStep({ companyId: f.companyId, run: { ...target, status: "running" }, qaStep, steps, qaRow: useRow!, contract });
    const freshConsumer = await createPublishConsumer({ companyId: f.companyId, workflowRunId: target.id,
      sourceFile: f.file, mode: "content", receiptPath: path.join(freshQa.snapshot.outputRoot, contract.resultFileName) });
    const freshDelivered = await prepareQaConsumer(freshConsumer);
    const freshBody = JSON.parse(freshDelivered.inputBytes!.toString());
    expect(freshBody.content.sha256).toBe(freshQa.receipt.input.sha256);
    expect(Buffer.from(freshBody.content.base64, "base64")).toEqual(await readFile(f.file));

    // (b) Cross-run reused publish reusing source run QA receipt over type=artifact product
    const f2 = await seedWorld(db, root, m => [
      { id: "write", name: "Write", type: "agent", agentId: m.ownerAgentId!, dependencies: [], graphWorkProductRequired: true },
      { id: "use", name: "Use", type: "agent", agentId: m.ownerAgentId!, dependencies: ["write"],
        workProductSelectors: { write: { type: "artifact", title: "content.json" } },
        toolArtifactContract: { schemaVersion: contract.resultSchemaVersion, role: "qa", inputStepId: "write" },
        toolArgs: { content: "{$steps.write.workProductPath}", assetsDir: "{$steps.write.siblingAssetsDir}" } } as never,
    ]);
    await db.update(issueWorkProducts).set({ type: "artifact" }).where(eq(issueWorkProducts.id, f2.product.id));
    await db.insert(toolDefinitions).values({ companyId: f2.companyId, name: "qa-check", adapterType: "builtin",
      adapterConfig: { artifactContract: contract } });
    const [def2] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, f2.definition.id));
    const steps2 = def2!.stepsJson as Array<{ id: string } & Record<string, unknown>>;
    await db.update(missions).set({ status: "active" }).where(eq(missions.id, f2.sourceMission.id));
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, f2.sourceRun.id));
    const [srcQaRow] = await db.insert(workflowStepRuns).values({ workflowRunId: f2.sourceRun.id, stepId: "use", status: "pending" }).returning();
    await mkdir(path.join(root, "missions", f2.sourceMission.id), { recursive: true });
    const [srcRun] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f2.sourceRun.id));
    const srcQa = await runQaOnStep({ companyId: f2.companyId, run: srcRun!, qaStep: steps2[1]!, steps: steps2, qaRow: srcQaRow!, contract });
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, f2.sourceRun.id));
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, f2.sourceMission.id));
    const target2 = await f2.admit();
    await materializeRun(target2.id, steps2);
    const reusedConsumer = await createPublishConsumer({ companyId: f2.companyId, workflowRunId: target2.id,
      sourceFile: f2.file, mode: "content", receiptPath: path.join(srcQa.snapshot.outputRoot, contract.resultFileName),
      pinnedProductId: f2.product.id, referencedStepId: "write" });
    const reusedDelivered = await prepareQaConsumer(reusedConsumer);
    const reusedBody = JSON.parse(reusedDelivered.inputBytes!.toString());
    expect(reusedBody.content.sha256).toBe(srcQa.receipt.input.sha256);
    expect(reusedBody.qa.sha256).toBe(srcQa.receipt.sha256);
    expect(Buffer.from(reusedBody.content.base64, "base64")).toEqual(await readFile(f2.file));
  }, 30_000);
});

describe("C02 qaCorrection -> Tool QA -> prepareQaConsumer (§3.3)", () => {
  async function setupC02PublishedQa() {
    const c = await issueC02(owned(), { mode: "html", quality: false });
    const request = await prepareConsumptionRequest(c);
    await writeConsumptionQaResult(c, request);
    const { receipt } = await verifyQaArtifact(request, consumptionTool, consumptionDeployment);
    await db.update(workflowStepRuns).set({ status: "completed", metadata: {
      artifactExecution: request.snapshot.artifactExecution,
      toolArtifactRequest: request.snapshot, toolArtifactReceipt: receipt } })
      .where(eq(workflowStepRuns.id, c.s.f.qa.id));
    const consumer = await createPublishConsumer({
      companyId: c.ref.companyId, workflowRunId: c.ref.workflowRunId, sourceFile: receipt.input.path,
      receiptPath: path.join(receipt.outputRoot, receipt.relativePath), mode: "html",
    });
    return { c, request, receipt, consumer };
  }

  it("delivers verified revision B bytes on happy path", async () => {
    const { c, receipt, consumer } = await setupC02PublishedQa();
    const origBytes = c.s.files.get("report.html")!;
    const revBBytes = commitBuffers("html", "new").get("report.html")!;
    expect(receipt.input.sha256).toBe(digest(revBBytes));
    expect(receipt.input.sha256).not.toBe(digest(origBytes));
    const delivered = await prepareQaConsumer(consumer);
    const body = JSON.parse(delivered.inputBytes!.toString());
    expect(body.content.sha256).toBe(digest(revBBytes));
    expect(Buffer.from(body.content.base64, "base64").equals(revBBytes)).toBe(true);
    expect(body.qa.sha256).toBe(receipt.sha256);
    expect(delivered.resultRoot).toBeDefined();
  }, 30_000);

  it("fails closed on post-QA live disk tamper of revision B without creating resultRoot", async () => {
    const { c, request, consumer } = await setupC02PublishedQa();
    const beforeDirs = await readdir(request.snapshot.root.path);
    const revRoot = c.applied.revisions[0]!.root;
    const revMain = path.join(revRoot, c.applied.revisions[0]!.mainRelativePath);
    await chmod(revRoot, 0o700);
    await chmod(revMain, 0o600);
    await writeFile(revMain, "<p>tampered after qa</p>");
    await expect(prepareQaConsumer(consumer)).rejects.toThrow("qa_artifact_consumer_producer_changed");
    expect(await readdir(request.snapshot.root.path)).toEqual(beforeDirs);
  }, 30_000);

  it("fails closed when revision B is superseded by C after QA passed", async () => {
    const { c, consumer } = await setupC02PublishedQa();
    await expect(prepareQaConsumer(consumer)).resolves.toBeDefined();
    await issueNextC02(c);
    await expect(prepareQaConsumer(consumer)).rejects.toThrow();
  }, 30_000);
});
