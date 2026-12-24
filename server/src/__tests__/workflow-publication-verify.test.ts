import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { effectIntents, issues, toolDefinitions, workflowDefinitions, workflowRuns, workflowStepOutputBindings, workflowStepRuns } from '@paperwork/db';
import type { ArtifactContract, ArtifactPublicationConfig } from '@paperwork/shared';
import { fixture, database } from './helpers/qa-receipt-fixture.js';
import { agentArtifactFixture } from './helpers/agent-artifact-tool-fixture.js';
import { freezeArtifactAttempt } from '../services/workflow/artifact-contract-runtime.js';
import { executeCoreWorkflowTool } from '../services/workflow/core-tool-executor.js';
import { readObject } from '../services/workflow/core-tool-context.js';
import { resolveWorkflowToolStepArgs } from '../services/workflow/tool-step-args.js';
import { workProductService } from '../services/work-products.js';
import { resolveMissionWorkProductPaths } from '../services/work-products/output-paths.js';
import * as selector from '../services/workflow/workproduct-selector.js';

// Explicit machine producer doubles; these do not claim the unavailable external verifier's format.
type SetupOpts = { publishId?: string; verifyIdentity?: ArtifactPublicationConfig['identity'] };
async function setup(receiptParam = 'publishResultPath', mutation = '', opts?: SetupOpts) {
  const pubId = opts?.publishId ?? 'article';
  const f = await fixture(), db = database(), qa = await f.invoke();
  expect(qa.status).toBe(200);
  const [qaStep] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.qaId));
  await db.update(workflowStepRuns).set({ status: 'completed', metadata: { ...qaStep.metadata,
    toolArtifactReceipt: qa.toolArtifactReceipt } }).where(eq(workflowStepRuns.id, f.qaId));
  const dir = path.dirname(f.content), publishId = randomUUID(), verifyId = randomUUID();
  const contract: ArtifactContract = { role: 'publication', resultFileName: 'published.json',
    resultAdapter: 'generic', resultSchemaVersion: 'workflow.publication-result.v1', inputParams: {},
    consumerParams: { receipt: 'review', content: 'source' }, deploymentFiles: ['publisher.mjs'],
    inputEnvelopeVersion: 'workflow.artifact-input.v1', publication: {
      identity: { param: 'entry' }, bindings: [{ resultPointer: '/date', parameter: 'day' }],
      publishedAt: { resultPointer: '/publishedAt', dateParam: 'day', suffix: 'T00:00:00Z' },
      command: 'publish', commandKeySeparator: ':',
      audience: { parameter: 'access', privateValue: 'hidden', privateResult: 'private', defaultResult: 'public' } } };
  const add = async (id: string, name: string, artifactContract: ArtifactContract, script: string) => {
    const command = path.join(dir, `${name}.mjs`);
    await writeFile(command, script);
    const adapterConfig = { command: `${process.execPath} ${command}`, workingDirectory: dir, artifactContract };
    await db.insert(toolDefinitions).values({ companyId: f.companyId, name, description: 'test', adapterType: 'builtin', adapterConfig });
    const metadata = { artifactExecution: freezeArtifactAttempt({ adapterConfig, step: {}, executionGeneration: 0, requestId: name }) };
    await db.insert(workflowStepRuns).values({ id, workflowRunId: f.runId, stepId: name, status: 'running', lastDispatchRequestId: name, metadata });
    return metadata;
  };
  const publishMetadata = await add(publishId, 'publisher', contract, `import fs from 'node:fs';
const v=JSON.parse(fs.readFileSync(0,'utf8')),url='https://example.org/article';
const r={schemaVersion:'workflow.publication-result.v1',ok:true,command:'publish',mode:'content',section:'articles',
id:'${pubId}',date:'2026-10-01',title:null,publishedAt:'2026-10-01T00:00:00Z',publicUrl:url,
scope:JSON.parse(process.env.PAPERCOMPANY_ARTIFACT_SCOPE),
inputDigest:{mode:'content',sha256:v.content.sha256,qaSha256:v.qa.sha256,assetManifest:v.assets.map(({fileName,sha256,byteSize})=>({fileName,sha256,byteSize}))},
cms:{ok:true,audience:'public',contentId:'${pubId}',slug:'${pubId}',publicUrl:url,liveStatus:200,blocks:1,assets:1,commandKey:'${pubId}:1',contentHash:'a'.repeat(64),contentBytes:123}};
fs.writeFileSync(4,JSON.stringify(r));`);
  const published = await executeCoreWorkflowTool({ db, companyId: f.companyId, workflowRunId: f.runId, stepRunId: publishId,
    stepId: 'publisher', requestId: 'publisher', toolName: 'publisher', parameters: {
      review: path.join(qa.toolArtifactReceipt!.outputRoot, qa.toolArtifactReceipt!.relativePath), source: f.content, entry: pubId, day: '2026-10-01' } });
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  const completedMetadata = { ...publishMetadata, toolResult: { success: true, requestId: 'publisher',
    artifactPath: published.artifactPath, data: published.body.data } };
  await db.update(workflowStepRuns).set({ status: 'completed', metadata: completedMetadata }).where(eq(workflowStepRuns.id, publishId));
  const verifyContract: ArtifactContract = { ...contract, role: 'publication-verify', resultFileName: 'verified.json',
    consumerParams: { receipt: receiptParam }, deploymentFiles: ['inspector.mjs'], publication: {
      ...contract.publication, identity: opts?.verifyIdentity, bindings: undefined, publishedAt: undefined, command: 'verify' } };
  await add(verifyId, 'inspector', verifyContract, `import fs from 'node:fs';
const v=JSON.parse(fs.readFileSync(0,'utf8')),r=JSON.parse(Buffer.from(v.content.base64,'base64'));
const args=process.argv.slice(2);if(!args.includes('${receiptParam === 'publishResultPath' ? '--publish-result-path' : '--durable-receipt'}'))process.exit(8);
r.command='verify';r.scope=JSON.parse(process.env.PAPERCOMPANY_ARTIFACT_SCOPE);
${mutation}
fs.writeFileSync(4,JSON.stringify(r));console.log(JSON.stringify({ok:true,artifactPath:'/untrusted/stdout.json'}));`);
  const invoke = (parameters: Record<string, unknown> = { [receiptParam]: published.artifactPath }) => executeCoreWorkflowTool({ db,
    companyId: f.companyId, workflowRunId: f.runId, stepRunId: verifyId, stepId: 'inspector', requestId: 'inspector',
    toolName: 'inspector', parameters });
  return { ...f, published, publishId, verifyId, completedMetadata, contract, verifyContract, invoke };
}

it.each(['publishResultPath', 'durableReceipt'])('consumes a durable publication via declared %s without requiring QA source params', async name => {
  const f = await setup(name), result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.artifactPath).toMatch(/\/verified.json$/);
  expect(JSON.parse(await readFile(result.artifactPath!, 'utf8'))).toMatchObject({ command: 'verify', id: 'article',
    scope: { companyId: f.companyId, stepRunId: f.verifyId, requestId: 'inspector' } });
}, 45000);
it.each([
  ['identity', "r.id='other';r.cms.contentId='other';r.cms.commandKey='other:1';"],
  ['date', "r.date='2026-10-02';"], ['digest', "r.inputDigest.sha256='b'.repeat(64);"],
  ['scope', "r.scope.requestId='old';"], ['url', "r.publicUrl=r.cms.publicUrl='https://example.org/other';"],
])('rejects verifier %s tampering instead of trusting successful stdout', async (_name, mutation) => {
  const f = await setup('publishResultPath', mutation), result = await f.invoke();
  expect(result.status).toBe(500); expect(result.artifactPath).toBeUndefined();
  expect(result.body.error).toMatch(/qa_publish_result_(target|input|scope)_mismatch/);
});
it.each(['bytes', 'request', 'incomplete', 'retry', 'iteration'])('rejects %s changes in durable publication authority before launching', async scenario => {
  const f = await setup(), db = database();
  if (scenario === 'bytes') {
    const raw = JSON.parse(await readFile(f.published.artifactPath!, 'utf8')); raw.id = 'changed';
    await chmod(f.published.artifactPath!, 0o600);
    await writeFile(f.published.artifactPath!, JSON.stringify(raw));
  } else await db.update(workflowStepRuns).set(
    scenario === 'request' ? { lastDispatchRequestId: 'new' } : scenario === 'retry' ? { retryCount: 1 }
      : scenario === 'iteration' ? { iterationIndex: 1 } : { status: 'running' }).where(eq(workflowStepRuns.id, f.publishId));
  const result = await f.invoke();
  expect(result.status).not.toBe(200); expect(result.artifactPath).toBeUndefined();
  expect(result.body.invocationProvenance).toBeNull();
});

// [2026-10-04 tech-scout 사고 교정] 종결/복구 세대 상승(발사 id·바이트 불변)은 완료 발행 권위를
// 무효화하지 않는다 — 검증기는 이를 소비한다.
it('consumes the durable publication across recovery generation bumps', async () => {
  const f = await setup(), db = database();
  await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, f.publishId));
  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.artifactPath).toMatch(/\/verified.json$/);
});
it('rejects an undeclared path parameter instead of routing by its familiar name', async () => {
  const f = await setup('durableReceipt'), result = await f.invoke({ publishResultPath: f.published.artifactPath });
  expect(result.status).toBe(409);
  expect(result.body.error).toBe('qa_artifact_consumer_receipt_required');
  expect(result.body.invocationProvenance).toBeNull();
});
it('rejects another run/company publication path even when the file is valid', async () => {
  const f = await setup(), other = await setup();
  const result = await f.invoke({ publishResultPath: other.published.artifactPath });
  expect(result.status).toBe(409);
  expect(result.body.error).toBe('qa_artifact_consumer_receipt_required');
  expect(result.body.invocationProvenance).toBeNull();
}, 45000);

// Selection is doubled only to exercise the corrected-QA map overwrite boundary; C02 tests
// cover real issuance/currentness/consumer validation. The publication and DB pins here are real.
it.each(['copy', 'new pin', 'existing pin', 'selected QA path'])(
  'keeps the canonical receipt when competing with a %s', async mode => {
  const f = await setup(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const copyPath = path.join(path.dirname(f.published.artifactPath!), '..', 'copy', 'published.json');
  await mkdir(path.dirname(copyPath), { recursive: true });
  await writeFile(copyPath, await readFile(f.published.artifactPath!, 'utf8'));
  const [issue] = await db.insert(issues).values({ companyId: f.companyId, missionId: f.missionId,
    title: 'Publish', status: 'done' }).returning();
  await db.update(workflowStepRuns).set({ issueId: issue.id }).where(eq(workflowStepRuns.id, f.publishId));
  const product = await workProductService(db).createForIssue(issue.id, f.companyId, {
    provider: 'local_file', type: 'document', title: 'published.json', status: 'active', metadata: { path: copyPath } });
  const pinned = mode === 'existing pin' ? (await db.insert(workflowStepOutputBindings).values({
    companyId: f.companyId, workflowRunId: f.runId, consumerStepRunId: f.verifyId,
    referencedStepId: 'publisher', workProductId: product.id }).returning()) : [];
  const selection = mode === 'selected QA path' ? vi.spyOn(selector, 'resolveSelectedPaths')
    .mockResolvedValue(new Map([['publisher', { file: copyPath, product, correction: {} } as never]])) : null;
  const publisher = { id: 'publisher', toolArtifactContract: { schemaVersion: f.contract.resultSchemaVersion,
    role: f.contract.role, inputStepId: 'source' } };
  const verify = { id: 'inspector', dependsOn: ['publisher'], toolArtifactContract: {
    schemaVersion: f.verifyContract.resultSchemaVersion, role: f.verifyContract.role, inputStepId: 'publisher' },
    ...(mode.includes('pin') ? { workProductSelectors: {} } : {}),
    toolArgs: { publishResultPath: '{$steps.publisher.workProductPath}' } };
  try {
    const parameters = await resolveWorkflowToolStepArgs({ db, run, step: verify,
      workflowSteps: [publisher, verify], consumerArtifactContract: f.verifyContract,
      ...(mode.includes('pin') ? { consumerStepRunId: f.verifyId } : {}) });
    expect(parameters).toEqual({ publishResultPath: f.published.artifactPath });
    const pins = await db.select().from(workflowStepOutputBindings)
      .where(eq(workflowStepOutputBindings.consumerStepRunId, f.verifyId));
    expect(pins).toEqual(pinned);
    const result = await f.invoke(parameters as Record<string, unknown>);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  } finally { selection?.mockRestore(); }
}, 45000);

it.each(['missing', 'bytes', 'company', 'run'])(
  'does not substitute a copy when canonical receipt authority is %s', async scenario => {
  const f = await setup(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const [issue] = await db.insert(issues).values({ companyId: f.companyId, missionId: f.missionId,
    title: 'Publish', status: 'done' }).returning();
  await db.update(workflowStepRuns).set({ issueId: issue.id }).where(eq(workflowStepRuns.id, f.publishId));
  await workProductService(db).createForIssue(issue.id, f.companyId, { provider: 'local_file',
    type: 'document', title: 'published.json', status: 'active', metadata: { path: f.content } });
  if (scenario === 'missing') await db.update(workflowStepRuns).set({ metadata: {} })
    .where(eq(workflowStepRuns.id, f.publishId));
  if (scenario === 'bytes') {
    await chmod(f.published.artifactPath!, 0o600);
    await writeFile(f.published.artifactPath!, '{}');
  }
  const publisher = { id: 'publisher', ...(scenario === 'missing' ? {} : { toolArtifactContract: {
    schemaVersion: f.contract.resultSchemaVersion, role: f.contract.role, inputStepId: 'source' } }) };
  const verify = { id: 'inspector', dependsOn: ['publisher'], toolArtifactContract: {
    schemaVersion: f.verifyContract.resultSchemaVersion, role: f.verifyContract.role, inputStepId: 'publisher' },
    toolArgs: { publishResultPath: '{$steps.publisher.workProductPath}' } };
  await expect(resolveWorkflowToolStepArgs({ db,
    run: { ...run, ...(scenario === 'company' ? { companyId: randomUUID() }
      : scenario === 'run' ? { id: randomUUID() } : {}) },
    step: verify, workflowSteps: [publisher, verify], consumerStepRunId: f.verifyId,
    consumerArtifactContract: f.verifyContract,
  })).rejects.toThrow(scenario === 'bytes' ? 'qa_publication_receipt_bytes_changed'
    : 'could not resolve an active local workProduct');
}, 45000);

const verifyIdentity: ArtifactPublicationConfig['identity'] = {
  param: 'id', format: 'date-prefixed-slug', dateParam: 'expectedDate',
  sourcePathParam: 'idSourcePath', sourceFieldParam: 'idSourceField',
};

// [S1-9 part 1 / run 1c8d71ae] An undeclared verify step is governed by its frozen registered
// contract: the receipt argument is a receipt reference, so the machine tool result wins over any
// agent-registered copy, and an unresolved receipt never falls back to one.
async function writePublisherCopy(sourcePath: string): Promise<string> {
  const copyPath = path.join(path.dirname(sourcePath), '..', 'copy', 'published.json');
  await mkdir(path.dirname(copyPath), { recursive: true });
  await writeFile(copyPath, await readFile(sourcePath, 'utf8'));
  return copyPath;
}

async function registerPublisherCopyOnNewIssue(f: Awaited<ReturnType<typeof setup>>, sourcePath: string): Promise<string> {
  const db = database(), copyPath = await writePublisherCopy(sourcePath);
  const [issue] = await db.insert(issues).values({ companyId: f.companyId, missionId: f.missionId,
    title: 'Publish', status: 'done' }).returning();
  await db.update(workflowStepRuns).set({ issueId: issue.id }).where(eq(workflowStepRuns.id, f.publishId));
  await workProductService(db).createForIssue(issue.id, f.companyId, { provider: 'local_file',
    type: 'document', title: 'published.json', status: 'active', metadata: { path: copyPath } });
  return copyPath;
}

it('resolves an undeclared verify step receipt from the tool result when a copy competes', async () => {
  const f = await setup(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  await registerPublisherCopyOnNewIssue(f, f.published.artifactPath!);
  const publisher = { id: 'publisher', toolArtifactContract: { schemaVersion: f.contract.resultSchemaVersion,
    role: f.contract.role, inputStepId: 'source' } };
  const verify = { id: 'inspector', dependsOn: ['publisher'],
    toolArgs: { publishResultPath: '{$steps.publisher.workProductPath}' } };
  const parameters = await resolveWorkflowToolStepArgs({ db, run, step: verify,
    workflowSteps: [publisher, verify], consumerArtifactContract: f.verifyContract });
  expect(parameters).toEqual({ publishResultPath: f.published.artifactPath });
  const result = await f.invoke(parameters as Record<string, unknown>);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.artifactPath).toMatch(/\/verified.json$/);
}, 45000);

it('resolves an undeclared verify step with another argument and a selector on a different step', async () => {
  const f = await setup(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  await registerPublisherCopyOnNewIssue(f, f.published.artifactPath!);
  const write = { id: 'write' };
  const publisher = { id: 'publisher', dependencies: ['write'], toolArtifactContract: { schemaVersion: f.contract.resultSchemaVersion,
    role: f.contract.role, inputStepId: 'source' } };
  const verify = { id: 'inspector', dependsOn: ['publisher', 'write'],
    toolArgs: { publishResultPath: '{$steps.publisher.workProductPath}', source: '{$steps.write.workProductPath}' },
    workProductSelectors: { write: { type: 'document', title: 'content.json' } } };
  const parameters = await resolveWorkflowToolStepArgs({ db, run, step: verify,
    workflowSteps: [write, publisher, verify], consumerArtifactContract: f.verifyContract });
  expect(parameters).toEqual({ publishResultPath: f.published.artifactPath, source: f.content });
  const result = await f.invoke(parameters as Record<string, unknown>);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
}, 45000);

it('refuses an undeclared verify step whose publish step has no tool result, never the copy', async () => {
  const f = await setup(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  await registerPublisherCopyOnNewIssue(f, f.published.artifactPath!);
  await db.update(workflowStepRuns).set({ metadata: {} }).where(eq(workflowStepRuns.id, f.publishId));
  const publisher = { id: 'publisher' };
  const verify = { id: 'inspector', dependsOn: ['publisher'],
    toolArgs: { publishResultPath: '{$steps.publisher.workProductPath}' } };
  await expect(resolveWorkflowToolStepArgs({ db, run, step: verify,
    workflowSteps: [publisher, verify], consumerArtifactContract: f.verifyContract }))
    .rejects.toThrow('could not resolve an active local workProduct');
}, 45000);

// Agent path: the agent calls the tool itself, so the server resolves the receipt argument from
// the step definition and the frozen contract, overriding whatever the agent sent for it.
async function redefineInspector<T extends { db: ReturnType<typeof database>; runId: string }>(
  f: T, patch: Record<string, unknown>): Promise<void> {
  const [run] = await f.db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const [definition] = await f.db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId));
  const steps = definition!.stepsJson as Array<Record<string, unknown>>;
  await f.db.update(workflowDefinitions).set({ stepsJson: steps.map(step => step.id === 'inspector'
    ? { ...step, toolArtifactContract: undefined, ...patch } : step) }).where(eq(workflowDefinitions.id, run.workflowId));
}

async function prepareAgentVerifyRun(f: Awaited<ReturnType<typeof agentArtifactFixture>>): Promise<{ publishedPath: string; copyPath: string }> {
  const qa = await f.call('qa');
  expect(qa.status, JSON.stringify(qa.body)).toBe(200);
  await f.finish('qa');
  const published = await f.call('publisher', f.publishArgs(qa.body.data.artifactPath));
  expect(published.status, JSON.stringify(published.body)).toBe(200);
  await f.finish('publisher');
  const copyPath = await writePublisherCopy(published.body.data.artifactPath as string);
  await workProductService(f.db).createForIssue(f.calls.publisher.issueId, f.companyId, { provider: 'local_file',
    type: 'document', title: 'published.json', status: 'active', metadata: { path: copyPath } });
  return { publishedPath: published.body.data.artifactPath as string, copyPath };
}

it('agent verify without declaration resolves the raw template the agent sent', async () => {
  const f = await agentArtifactFixture();
  await redefineInspector(f, {});
  const { publishedPath } = await prepareAgentVerifyRun(f);
  const verified = await f.call('inspector', { publishedRecord: '{$steps.publisher.workProductPath}' });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  const step = await f.step('inspector');
  expect(readObject(step.metadata.toolInvocation).args).toEqual({ publishedRecord: publishedPath });
  expect(verified.body.data.scope).toMatchObject({ stepRunId: f.verifyId, requestId: step.lastDispatchRequestId });
}, 45000);

it('agent verify without declaration overrides the copy path the agent sent', async () => {
  const f = await agentArtifactFixture();
  await redefineInspector(f, {});
  const { publishedPath, copyPath } = await prepareAgentVerifyRun(f);
  const verified = await f.call('inspector', { publishedRecord: copyPath });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  expect(readObject((await f.step('inspector')).metadata.toolInvocation).args)
    .toEqual({ publishedRecord: publishedPath });
}, 45000);

it('agent verify without declaration keeps other agent arguments with a selector on another step', async () => {
  const f = await agentArtifactFixture();
  await redefineInspector(f, { workProductSelectors: { write: { type: 'document', title: 'content.json' } } });
  const { publishedPath } = await prepareAgentVerifyRun(f);
  const verified = await f.call('inspector', { publishedRecord: '{$steps.publisher.workProductPath}', expectedDate: '2026-10-01' });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  expect(readObject((await f.step('inspector')).metadata.toolInvocation).args)
    .toEqual({ publishedRecord: publishedPath, expectedDate: '2026-10-01' });
}, 45000);

it('agent verify without declaration refuses an unresolved receipt without storing an attempt', async () => {
  const f = await agentArtifactFixture();
  await redefineInspector(f, {});
  const { copyPath } = await prepareAgentVerifyRun(f);
  // The publish step no longer has a durable tool result: only the registered copy remains.
  const publisherRow = await f.step('publisher');
  const { toolResult: _dropped, ...keptMetadata } = publisherRow.metadata ?? {};
  await f.db.update(workflowStepRuns).set({ metadata: keptMetadata }).where(eq(workflowStepRuns.id, f.publishId));
  const before = await f.step('inspector');
  const refused = await f.call('inspector', { publishedRecord: copyPath });
  expect(refused.status).toBe(422);
  expect(String(refused.body.error)).toContain('qa_publication_receipt_unavailable');
  const after = await f.step('inspector');
  expect(after.lastDispatchRequestId).toBe(before.lastDispatchRequestId);
  expect(after.metadata?.toolInvocation).toBeUndefined();
  expect(after.metadata?.toolQueue).toBeUndefined();
}, 45000);

it('resolves runOutputDir for publication-verify idSourcePath without creating effectIntents', async () => {
  const f = await setup('publishResultPath', '', { publishId: '20261001-article', verifyIdentity }), db = database();
  const runPaths = await resolveMissionWorkProductPaths(db, { companyId: f.companyId, missionId: f.missionId, workflowRunId: f.runId });
  const idSourcePath = path.join(runPaths!.runOutputDir!, 'selection.json');
  await mkdir(path.dirname(idSourcePath), { recursive: true });
  await writeFile(idSourcePath, JSON.stringify({ selection: { publicTopicSlug: 'article' } }));
  const beforeIntents = await db.select().from(effectIntents).where(eq(effectIntents.companyId, f.companyId));
  const result = await f.invoke({ publishResultPath: f.published.artifactPath, expectedDate: '2026-10-01',
    idSourcePath, idSourceField: 'selection.publicTopicSlug' });
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(result.artifactPath).toMatch(/\/verified\.json$/);
  const afterIntents = await db.select().from(effectIntents).where(eq(effectIntents.companyId, f.companyId));
  expect(afterIntents).toEqual(beforeIntents);
  expect(afterIntents.some(row => row.attemptRunId === 'inspector')).toBe(false);
}, 45000);

it('rejects publication-verify when idSourcePath inside runOutputDir has a mismatched slug', async () => {
  const f = await setup('publishResultPath', '', { publishId: '20261001-article', verifyIdentity }), db = database();
  const runPaths = await resolveMissionWorkProductPaths(db, { companyId: f.companyId, missionId: f.missionId, workflowRunId: f.runId });
  const idSourcePath = path.join(runPaths!.runOutputDir!, 'selection.json');
  await mkdir(path.dirname(idSourcePath), { recursive: true });
  await writeFile(idSourcePath, JSON.stringify({ selection: { publicTopicSlug: 'other-slug' } }));
  const result = await f.invoke({ publishResultPath: f.published.artifactPath, expectedDate: '2026-10-01',
    idSourcePath, idSourceField: 'selection.publicTopicSlug' });
  expect(result.status, JSON.stringify(result.body)).toBe(500);
  expect(result.artifactPath).toBeUndefined();
  expect(String((result.body as { error?: string }).error)).toContain('qa_publish_result_target_mismatch');
}, 45000);

it('rejects publication-verify when idSourcePath points to a valid JSON file outside runOutputDir', async () => {
  const f = await setup('publishResultPath', '', { publishId: '20261001-article', verifyIdentity }), db = database();
  const runPaths = await resolveMissionWorkProductPaths(db, { companyId: f.companyId, missionId: f.missionId, workflowRunId: f.runId });
  const outsidePath = path.resolve(runPaths!.runOutputDir!, '..', 'outside-selection.json');
  await mkdir(path.dirname(outsidePath), { recursive: true });
  await writeFile(outsidePath, JSON.stringify({ selection: { publicTopicSlug: 'article' } }));
  const result = await f.invoke({ publishResultPath: f.published.artifactPath, expectedDate: '2026-10-01',
    idSourcePath: outsidePath, idSourceField: 'selection.publicTopicSlug' });
  expect(result.status, JSON.stringify(result.body)).toBe(500);
  expect(result.artifactPath).toBeUndefined();
  expect(String((result.body as { error?: string }).error)).toContain('qa_publish_result_id_source_invalid');
}, 45000);
