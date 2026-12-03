import { expect, it, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { toolDefinitions, workflowStepRuns } from "@paperclipai/db";
import { database, fixture } from "./helpers/qa-receipt-fixture.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";

const { wakeup } = vi.hoisted(() => ({ wakeup: vi.fn(async () => null) }));
vi.mock("../services/heartbeat.js", async importOriginal => ({
  ...await importOriginal<typeof import("../services/heartbeat.js")>(),
  heartbeatService: () => ({ wakeup }),
}));
vi.mock("../services/issue-assignment-wakeup.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>();
  return { ...actual, queueIssueAssignmentWakeup: (input: Parameters<typeof actual.queueIssueAssignmentWakeup>[0]) =>
    actual.queueIssueAssignmentWakeup({ ...input, heartbeat: { wakeup } }) };
});

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

const DEFAULT_ANCILLARY_FILES = [
  { name: "imagegenResult", sourceFileName: "imagegen_result.json" },
  { name: "cardProvenance", sourceFileName: "provenance.json" },
];

async function useGenericQaContract(
  f: Awaited<ReturnType<typeof fixture>>,
  contentAncillaryFiles: { name: string; sourceFileName: string }[] | undefined = DEFAULT_ANCILLARY_FILES,
  opts?: { omitAncillary?: boolean },
) {
  const contract = { ...f.adapterConfig.artifactContract,
    resultSchemaVersion: "workflow.qa-result.v1", resultAdapter: "generic" as const,
    ...(opts?.omitAncillary ? {} : { contentAncillaryFiles }) };
  const adapterConfig = { ...f.adapterConfig, artifactContract: contract };
  await database().update(toolDefinitions).set({ adapterConfig }).where(eq(toolDefinitions.id, f.toolId));
  const step = { id: "qa", name: "QA", type: "tool", agentId: "", dependencies: ["write"], toolNames: ["local-qa"],
    toolArtifactContract: { schemaVersion: "workflow.qa-result.v1", role: "qa", inputStepId: "write" } };
  await database().update(workflowStepRuns).set({ metadata: { artifactExecution: freezeArtifactAttempt({
    adapterConfig, step, executionGeneration: 2, requestId: f.requestId }) } }).where(eq(workflowStepRuns.id, f.qaId));
}

async function writeGenericQaScript(f: Awaited<ReturnType<typeof fixture>>) {
  const script = path.join(f.adapterConfig.workingDirectory, f.adapterConfig.artifactContract.deploymentFiles[0]);
  await writeFile(script, `import{readFileSync,writeFileSync}from'node:fs';
const v=JSON.parse(readFileSync(0,'utf8'));
writeFileSync(new URL('./captured-input.json',import.meta.url),JSON.stringify(v));
const part=({fileName,sha256,byteSize})=>({fileName,sha256,byteSize});
const q={schemaVersion:'workflow.qa-result.v1',ok:true,checks:[{id:'fixture',ok:true}],
 inputDigest:{sha256:v.content.sha256,mode:'content'},assetManifest:v.assets.map(part),ancillaryManifest:(v.ancillary??[]).map(part)};
writeFileSync(4,JSON.stringify(q));`);
  return script;
}

it("content mode transports optional imagegen and provenance ancillary files", async () => {
  const f = await fixture();
  const draftDir = path.dirname(f.assetsDir);
  const imagegen = JSON.stringify({ ok: true, provider: "gpt", reference_images: ["inple.png"] });
  const provenance = JSON.stringify({ schema: "mock-infographic.provenance.v1", generation: { provider: "gpt" } });
  await writeFile(path.join(draftDir, "imagegen_result.json"), imagegen);
  await writeFile(path.join(draftDir, "provenance.json"), provenance);
  const script = await writeGenericQaScript(f);
  await useGenericQaContract(f);

  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const transported = JSON.parse(await readFile(path.join(path.dirname(script), "captured-input.json"), "utf8")) as {
    mode?: string; ancillary?: { fileName: string; base64: string; sha256: string; byteSize: number }[] };
  expect(transported.mode).toBeUndefined();
  expect(transported.ancillary?.map(({ fileName, sha256: digest, byteSize }) => ({ fileName, sha256: digest, byteSize }))).toEqual([
    { fileName: "imagegenResult", sha256: sha256(imagegen), byteSize: Buffer.byteLength(imagegen) },
    { fileName: "cardProvenance", sha256: sha256(provenance), byteSize: Buffer.byteLength(provenance) },
  ]);
  expect(transported.ancillary?.map(entry => Buffer.from(entry.base64, "base64").toString("utf8"))).toEqual([imagegen, provenance]);
  expect(result.body.data.ancillaryManifest).toEqual([
    { fileName: "imagegenResult", sha256: sha256(imagegen), byteSize: Buffer.byteLength(imagegen) },
    { fileName: "cardProvenance", sha256: sha256(provenance), byteSize: Buffer.byteLength(provenance) },
  ]);
});

it("content mode omits optional ancillary files cleanly when absent", async () => {
  const f = await fixture();
  const script = await writeGenericQaScript(f);
  await useGenericQaContract(f);

  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const transported = JSON.parse(await readFile(path.join(path.dirname(script), "captured-input.json"), "utf8")) as {
    mode?: string; ancillary?: unknown[] };
  expect(transported.mode).toBeUndefined();
  expect(transported.ancillary).toBeUndefined();
  expect(result.body.data.ancillaryManifest).toEqual([]);
});

it("generic contract does not sweep undeclared files on disk into QA inputs", async () => {
  const f = await fixture();
  const draftDir = path.dirname(f.assetsDir);
  await writeFile(path.join(draftDir, "imagegen_result.json"), JSON.stringify({ ok: true }));
  await writeFile(path.join(draftDir, "provenance.json"), JSON.stringify({ schema: "test" }));
  const script = await writeGenericQaScript(f);
  await useGenericQaContract(f, undefined, { omitAncillary: true });

  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const transported = JSON.parse(await readFile(path.join(path.dirname(script), "captured-input.json"), "utf8")) as {
    ancillary?: unknown[];
  };
  expect(transported.ancillary).toBeUndefined();
  expect(result.body.data.ancillaryManifest).toEqual([]);
});

it("legacy-qa contract preserves A1 ancillary file sweep when contentAncillaryFiles is omitted", async () => {
  const f = await fixture();
  const draftDir = path.dirname(f.assetsDir);
  const imagegen = JSON.stringify({ ok: true, provider: "gpt" });
  const provenance = JSON.stringify({ schema: "mock-infographic.provenance.v1" });
  await writeFile(path.join(draftDir, "imagegen_result.json"), imagegen);
  await writeFile(path.join(draftDir, "provenance.json"), provenance);
  const script = path.join(f.adapterConfig.workingDirectory, f.adapterConfig.artifactContract.deploymentFiles[0]);
  await writeFile(script, `import{readFileSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';
const a=Object.fromEntries(process.argv.slice(3).reduce((r,v,i,all)=>i%2?r:[...r,[v.slice(2),all[i+1]]],[]));
const v=JSON.parse(readFileSync(0,'utf8'));
writeFileSync(new URL('./captured-legacy-input.json',import.meta.url),JSON.stringify(v));
const h=b=>createHash('sha256').update(b).digest('hex'), asset=Buffer.from(v.assets[0].base64,'base64');
const q={schemaVersion:'manual-onboarding.qa.v1',command:'qa',mode:'content',section:'tech-blog',ok:true,checkedAt:new Date().toISOString(),checks:[{id:'fixture',ok:true,detail:null}],artifactPath:a.out,contentSha256:h(Buffer.from(v.content.base64,'base64')),assetManifest:[{fileName:'hero.png',sha256:h(asset),byteSize:asset.length}]};
writeFileSync(4,JSON.stringify(q));`);

  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const transported = JSON.parse(await readFile(path.join(path.dirname(script), "captured-legacy-input.json"), "utf8")) as {
    ancillary?: { fileName: string; sha256: string; byteSize: number }[];
  };
  expect(transported.ancillary?.map(({ fileName, sha256: digest, byteSize }) => ({ fileName, sha256: digest, byteSize }))).toEqual([
    { fileName: "imagegenResult", sha256: sha256(imagegen), byteSize: Buffer.byteLength(imagegen) },
    { fileName: "cardProvenance", sha256: sha256(provenance), byteSize: Buffer.byteLength(provenance) },
  ]);
});
