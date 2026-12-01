import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { activityLog, effectIntents, toolDefinitions, workflowStepRuns } from "@paperclipai/db";
import type { ArtifactContract } from "@paperclipai/shared";
import { database, fixture } from "./helpers/qa-receipt-fixture.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { executeCoreWorkflowTool } from "../services/workflow/core-tool-executor.js";

const publishContract: ArtifactContract = {
  role: "publication",
  resultFileName: "published.json",
  resultAdapter: "generic",
  resultSchemaVersion: "workflow.publication-result.v1",
  inputParams: {},
  consumerParams: { receipt: "review", content: "source" },
  deploymentFiles: ["publisher.mjs"],
  inputEnvelopeVersion: "workflow.artifact-input.v1",
  publication: {
    identity: { param: "entry" },
    bindings: [{ resultPointer: "/date", parameter: "day" }],
    publishedAt: { resultPointer: "/publishedAt", dateParam: "day", suffix: "T00:00:00Z" },
    command: "publish",
    commandKeySeparator: ":",
    audience: { parameter: "access", privateValue: "hidden", privateResult: "private", defaultResult: "public" },
  },
};

async function setupPublisher(failFirst: boolean) {
  const f = await fixture();
  const db = database();
  const qa = await f.invoke();
  expect(qa.status, JSON.stringify(qa.body)).toBe(200);
  const [qaStep] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.qaId));
  await db.update(workflowStepRuns).set({
    status: "completed",
    metadata: { ...qaStep.metadata, toolArtifactReceipt: qa.toolArtifactReceipt },
  }).where(eq(workflowStepRuns.id, f.qaId));
  const dir = path.dirname(f.content);
  const countPath = path.join(dir, "publisher-count.txt");
  const publishedPath = path.join(dir, "publisher-success-count.txt");
  const script = path.join(dir, "publisher.mjs");
  await writeFile(script, `import fs from 'node:fs';
const countPath=${JSON.stringify(countPath)},publishedPath=${JSON.stringify(publishedPath)};
const count=fs.existsSync(countPath)?Number(fs.readFileSync(countPath,'utf8')):0;
fs.writeFileSync(countPath,String(count+1));
if (${failFirst ? "count===0" : "false"}) process.exit(2);
const v=JSON.parse(fs.readFileSync(0,'utf8')),url='https://example.org/article',args=process.argv.slice(2),day=args.includes('--day')?args[args.indexOf('--day')+1]:'2026-10-01';
const successes=fs.existsSync(publishedPath)?Number(fs.readFileSync(publishedPath,'utf8')):0;
fs.writeFileSync(publishedPath,String(successes+1));
const r={schemaVersion:'workflow.publication-result.v1',ok:true,command:'publish',mode:'content',section:'articles',
id:'article',date:day,title:null,publishedAt:day+'T00:00:00Z',publicUrl:url,
scope:JSON.parse(process.env.PAPERCOMPANY_ARTIFACT_SCOPE),
inputDigest:{mode:'content',sha256:v.content.sha256,qaSha256:v.qa.sha256,assetManifest:v.assets.map(({fileName,sha256,byteSize})=>({fileName,sha256,byteSize}))},
cms:{ok:true,audience:'public',contentId:'article',slug:'article',publicUrl:url,liveStatus:200,blocks:1,assets:1,
commandKey:'article:1',contentHash:'a'.repeat(64),contentBytes:123}};
fs.writeFileSync(4,JSON.stringify(r));`);
  const adapterConfig = {
    command: `${process.execPath} ${script}`,
    workingDirectory: dir,
    artifactContract: publishContract,
  };
  const publishId = randomUUID();
  const requestId = `${f.runId}:publish:1`;
  await db.insert(toolDefinitions).values({
    companyId: f.companyId,
    name: "cms-publisher",
    description: "CMS publisher double",
    adapterType: "builtin",
    adapterConfig,
  });
  await db.insert(workflowStepRuns).values({
    id: publishId,
    workflowRunId: f.runId,
    stepId: "publish",
    status: "running",
    lastDispatchRequestId: requestId,
    metadata: { artifactExecution: freezeArtifactAttempt({ adapterConfig, step: {}, executionGeneration: 0, requestId }) },
  });
  const parameters = {
    review: path.join(qa.toolArtifactReceipt!.outputRoot, qa.toolArtifactReceipt!.relativePath),
    source: f.content,
    entry: "article",
    day: "2026-10-01",
    access: "public",
  };
  const reseat = async (nextRequestId: string) => {
    await db.update(workflowStepRuns).set({
      lastDispatchRequestId: nextRequestId,
      metadata: { artifactExecution: freezeArtifactAttempt({ adapterConfig, step: {}, executionGeneration: 0, requestId: nextRequestId }) },
    }).where(eq(workflowStepRuns.id, publishId));
  };
  const invoke = (overrides: Record<string, unknown> = {}, attemptRequestId = requestId) => executeCoreWorkflowTool({
    db,
    companyId: f.companyId,
    workflowRunId: f.runId,
    stepRunId: publishId,
    stepId: "publish",
    requestId: attemptRequestId,
    toolName: "cms-publisher",
    parameters: { ...parameters, ...overrides },
  });
  return { ...f, db, invoke, reseat, countPath, publishedPath, publishId };
}

async function readCount(file: string) {
  try { return Number(await readFile(file, "utf8")); } catch { return 0; }
}

async function cmsRows(db: ReturnType<typeof database>, companyId: string) {
  return db.select().from(effectIntents).where(eq(effectIntents.companyId, companyId));
}

it("re-applies a recorded-not-applied publish intent once for the same payload and publishes once", async () => {
  const f = await setupPublisher(true);
  const first = await f.invoke();
  expect(first.status).toBe(500);
  expect(await readCount(f.countPath)).toBe(1);
  expect(await readCount(f.publishedPath)).toBe(0);
  const retryRequestId = `${f.runId}:publish:2`;
  await f.reseat(retryRequestId);
  const second = await f.invoke({}, retryRequestId);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(await readCount(f.countPath)).toBe(2);
  expect(await readCount(f.publishedPath)).toBe(1);
  const rows = await cmsRows(f.db, f.companyId);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("applied");
}, 45000);

it("refuses a different payload for the same unapplied content with a typed 409 and stored snapshot", async () => {
  const f = await setupPublisher(true);
  expect((await f.invoke()).status).toBe(500);
  const retryRequestId = `${f.runId}:publish:2`;
  await f.reseat(retryRequestId);
  const conflict = await f.invoke({ day: "2026-10-02" }, retryRequestId);
  expect(conflict.status).toBe(409);
  expect(conflict.body.error).toBe("cms_publish_intent_conflict");
  expect(conflict.body.details?.storedIntent).toMatchObject({
    contentId: "article",
    payload: expect.objectContaining({ parameters: expect.objectContaining({ day: "2026-10-01" }) }),
  });
  expect(await readCount(f.countPath)).toBe(1);
  const rows = await cmsRows(f.db, f.companyId);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("intent");
}, 45000);

it("expires an old never-applied intent and lets a corrected payload proceed", async () => {
  const f = await setupPublisher(true);
  expect((await f.invoke()).status).toBe(500);
  const [row] = await cmsRows(f.db, f.companyId);
  const summary = { ...(row.resultSummary ?? {}) };
  delete summary.applyAttempts;
  await f.db.update(effectIntents).set({
    createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    resultSummary: summary,
  }).where(eq(effectIntents.effectId, row.effectId));
  const retryRequestId = `${f.runId}:publish:2`;
  await f.reseat(retryRequestId);
  const recovered = await f.invoke({ day: "2026-10-02" }, retryRequestId);
  expect(recovered.status, JSON.stringify(recovered.body)).toBe(200);
  expect(await readCount(f.countPath)).toBe(2);
  const rows = await cmsRows(f.db, f.companyId);
  expect(rows.map(row => row.status).sort()).toEqual(["applied", "expired"]);
  const audits = await f.db.select().from(activityLog).where(eq(activityLog.action, "cms_publish_intent.expired"));
  expect(audits.length).toBeGreaterThan(0);
}, 45000);

it("replays a restart without publishing twice", async () => {
  const f = await setupPublisher(false);
  const first = await f.invoke();
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(await readCount(f.countPath)).toBe(1);
  const retryRequestId = `${f.runId}:publish:2`;
  await f.reseat(retryRequestId);
  const replay = await f.invoke({}, retryRequestId);
  expect(replay.status, JSON.stringify(replay.body)).toBe(200);
  expect(await readCount(f.countPath)).toBe(1);
  expect(await readCount(f.publishedPath)).toBe(1);
  const rows = await cmsRows(f.db, f.companyId);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("applied");
}, 45000);
