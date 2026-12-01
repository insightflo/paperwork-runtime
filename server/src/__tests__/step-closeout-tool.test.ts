import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  issues,
  missions,
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { workflowIssueCompleteSchema } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { registerWorkflowArtifact } from "../services/workflow/agent-api.js";
import { executeStepCloseoutTool } from "../services/workflow/step-closeout-tool.js";
import { selectSameRunWorkProduct } from "../services/workflow/workproduct-same-run.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const CONTRACT = {
  role: "qa",
  resultFileName: "result.json",
  resultSchemaVersion: "qa.result.v1",
  resultAdapter: "generic",
  inputParams: {},
  deploymentFiles: ["result.json"],
  inputEnvelopeVersion: "qa.input.v1",
};

describeDb("step-closeout workProduct registration", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-step-closeout-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
    tempDirs.clear();
    await db.delete(activityLog);
    await db.delete(workflowTransitionEvents);
    await db.delete(issueWorkProducts);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(issues);
    await db.delete(toolDefinitions);
    await db.delete(workflowDefinitions);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(options: { required?: boolean; contract?: boolean } = {}) {
    const required = options.required ?? true;
    const ids = Object.fromEntries(["company", "agent", "mission", "workflow", "run", "issue", "stepRun", "wake", "heartbeat"]
      .map((key) => [key, randomUUID()])) as Record<string, string>;
    const root = await mkdtemp(path.join(tmpdir(), "closeout-root-"));
    tempDirs.add(root);
    const prefix = `C${ids.company.replaceAll("-", "").slice(0, 7).toUpperCase()}`;
    await db.insert(companies).values({ id: ids.company, name: "Closeout Co", issuePrefix: prefix, workProductRoot: root });
    await db.insert(agents).values({ id: ids.agent, companyId: ids.company, name: "Producer", role: "operator",
      status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: ids.mission, companyId: ids.company, ownerAgentId: ids.agent, title: "Closeout mission" });
    const step: Record<string, unknown> = { id: "produce", name: "Produce", agentId: ids.agent, dependencies: [],
      graphWorkProductRequired: required, ...(options.contract ? { toolName: "contract-tool" } : {}) };
    await db.insert(workflowDefinitions).values({ id: ids.workflow, companyId: ids.company, name: "closeout-flow", stepsJson: [step] });
    await db.insert(workflowRuns).values({ id: ids.run, workflowId: ids.workflow, companyId: ids.company,
      missionId: ids.mission, triggeredBy: "test", status: "running" });
    await db.insert(issues).values({ id: ids.issue, companyId: ids.company, missionId: ids.mission, identifier: `${prefix}-1`,
      title: "Produce", status: "in_progress", originKind: "workflow_execution", originRunId: ids.run,
      assigneeAgentId: ids.agent, startedAt: new Date("2026-01-01T00:00:00.000Z") });
    await db.insert(workflowStepRuns).values({ id: ids.stepRun, workflowRunId: ids.run, stepId: "produce", issueId: ids.issue,
      status: "running", startedAt: new Date("2026-01-01T00:00:01.000Z"), metadata: { graphWorkProductRequired: required } });
    const proof = { schemaVersion: 1, companyId: ids.company, agentId: ids.agent, issueId: ids.issue, missionId: ids.mission,
      workflowRunId: ids.run, stepRunId: ids.stepRun, executionGeneration: 0, retryCount: 0, iterationIndex: 0,
      wakeupRequestId: ids.wake, parentHeartbeatRunId: null };
    await db.insert(agentWakeupRequests).values({ id: ids.wake, companyId: ids.company, agentId: ids.agent, source: "automation",
      status: "completed", issueId: ids.issue, missionId: ids.mission, workflowRunId: ids.run, workflowStepRunId: ids.stepRun,
      workflowExecutionGeneration: 0, runId: ids.heartbeat, requestedAt: new Date("2026-01-01T00:00:02.000Z"),
      payload: { __paperclipWorkflowProducerAttempt: proof } });
    await db.insert(heartbeatRuns).values({ id: ids.heartbeat, companyId: ids.company, agentId: ids.agent, issueId: ids.issue,
      status: "running", wakeupRequestId: ids.wake, workflowStepRunId: ids.stepRun, workflowExecutionGeneration: 0,
      startedAt: new Date("2026-01-01T00:00:03.000Z") });
    if (options.contract) await db.insert(toolDefinitions).values({ companyId: ids.company, name: "contract-tool",
      adapterType: "builtin", adapterConfig: { artifactContract: CONTRACT } });
    const stepDir = path.join(root, "missions", ids.mission, "runs", ids.run, "steps", "produce");
    await mkdir(stepDir, { recursive: true });
    return { ...ids, root, stepDir };
  }

  const invoke = (w: Awaited<ReturnType<typeof seed>>, parameters: Record<string, unknown>) => executeStepCloseoutTool({
    db, companyId: w.company, agentId: w.agent, heartbeatRunId: w.heartbeat, issueId: w.issue,
    toolName: "step-closeout", parameters,
  });
  const products = (w: Awaited<ReturnType<typeof seed>>) => db.select().from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.companyId, w.company), eq(issueWorkProducts.issueId, w.issue)));

  async function expectNoCloseout(w: Awaited<ReturnType<typeof seed>>) {
    expect((await db.select().from(issues).where(eq(issues.id, w.issue)))[0]?.status).toBe("in_progress");
    expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.stepRun)))[0]?.status).toBe("running");
    expect(await products(w)).toHaveLength(0);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, w.issue))).toHaveLength(0);
  }

  it.each(["agentId", "heartbeatRunId"] as const)("requires authenticated %s", async (key) => {
    const result = await executeStepCloseoutTool({ db, companyId: "company", agentId: "agent", heartbeatRunId: "heartbeat",
      issueId: "issue", toolName: "step-closeout", parameters: {}, [key]: undefined });
    expect(result).toMatchObject({ status: 403, body: { error: "step_closeout_identity_required" } });
  });

  it.each([
    [{ status: "blocked" }, "invalid_step_closeout_request"],
    [{ comment: "x".repeat(32_001) }, "invalid_step_closeout_request"],
    [{ artifactPaths: Array(17).fill("/absolute") }, "invalid_step_closeout_request"],
    [{ artifactPaths: ["relative.txt"] }, "step_closeout_artifact_invalid"],
    [{}, "step_closeout_issue_required"],
  ])("rejects invalid requests before opening a transaction (%#)", async (parameters, error) => {
    const result = await executeStepCloseoutTool({ db, companyId: "company", agentId: "agent", heartbeatRunId: "heartbeat",
      toolName: "step-closeout", parameters });
    expect(result).toMatchObject({ status: 422, body: { error } });
  });

  it("returns 404 for a missing issue and 403 for an assignee mismatch without closeout writes", async () => {
    const missing = await executeStepCloseoutTool({ db, companyId: randomUUID(), agentId: "agent", heartbeatRunId: "heartbeat",
      issueId: randomUUID(), toolName: "step-closeout", parameters: {} });
    expect(missing.status).toBe(404);
    const w = await seed({ required: false });
    expect((await invoke(w, { artifactPaths: [] })).status).toBe(200);
    const conflictWorld = await seed({ required: false });
    const result = await executeStepCloseoutTool({ db, companyId: conflictWorld.company, agentId: randomUUID(),
      heartbeatRunId: conflictWorld.heartbeat, issueId: conflictWorld.issue, toolName: "step-closeout", parameters: {} });
    expect(result.status).toBe(403);
    expect((await db.select().from(issues).where(eq(issues.id, conflictWorld.issue)))[0]?.status).toBe("in_progress");
  });

  it("moves an unassigned issue to review without completing linked steps or registering", async () => {
    const w = await seed();
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, w.issue));
    const artifact = path.join(w.stepDir, "review.md");
    await writeFile(artifact, "review");
    expect((await invoke(w, { status: "in_review", artifactPaths: [artifact] })).status).toBe(200);
    expect(await products(w)).toHaveLength(0);
    expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.stepRun)))[0]?.status).toBe("running");
  });

  it("registers a declared artifact atomically with a producer seal and the same-run selector consumes exactly one", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "# result\n");
    const result = await invoke(w, { artifactPaths: [artifact], comment: "done" });
    expect(result.status).toBe(200);
    const rows = await products(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "artifact", provider: "local_file", externalId: artifact,
      title: "report.md", createdByRunId: w.heartbeat });
    expect(rows[0]?.metadata).toMatchObject({ path: artifact, registeredVia: "workflow_step_closeout",
      workflowProducer: { companyId: w.company, missionId: w.mission, workflowRunId: w.run, stepRunId: w.stepRun,
        stepId: "produce", executionGeneration: 0, retryCount: 0, iterationIndex: 0, heartbeatRunId: w.heartbeat,
        byteSize: 9 } });
    expect((rows[0]?.metadata?.workflowProducer as { sha256?: string })?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const selected = await selectSameRunWorkProduct(db, { companyId: w.company, workflowRunId: w.run, stepId: "produce",
      selector: { type: "artifact", title: "report.md" } });
    expect(selected.product.id).toBe(rows[0]?.id);
    expect((await db.select().from(issues).where(eq(issues.id, w.issue)))[0]?.status).toBe("done");
    expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.stepRun)))[0]?.status).toBe("completed");
  });

  it("restamps an existing same-path registration instead of creating a second product", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "first");
    const issue = (await db.select().from(issues).where(eq(issues.id, w.issue)))[0]!;
    const existing = await registerWorkflowArtifact({ db, issue, actor: { actorType: "agent", actorId: w.agent, agentId: w.agent, runId: w.heartbeat },
      data: { path: artifact, type: "artifact" } });
    expect(existing.metadata?.registeredVia).toBe("workflow_api");
    expect((await invoke(w, { artifactPaths: [artifact] })).status).toBe(200);
    const rows = await products(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(existing.id);
    expect(rows[0]?.metadata?.registeredVia).toBe("workflow_step_closeout");
    expect(rows[0]?.createdByRunId).toBe(w.heartbeat);
  });

  it.each(["missing", "empty", "directory", "oversized", "symlink", "outside-root"])("rejects a %s artifact before completion", async (kind) => {
    const w = await seed();
    const artifact = path.join(w.stepDir, `${kind}.bin`);
    if (kind === "empty") await writeFile(artifact, "");
    if (kind === "directory") await mkdir(artifact);
    if (kind === "oversized") { await writeFile(artifact, "x"); await truncate(artifact, 64 * 1024 * 1024 + 1); }
    if (kind === "symlink") {
      const target = path.join(w.stepDir, "target.bin");
      await writeFile(target, "target");
      await symlink(target, artifact);
    }
    const candidate = kind === "outside-root" ? path.join(w.root, "outside.bin") : artifact;
    if (kind === "outside-root") await writeFile(candidate, "outside");
    const result = await invoke(w, { artifactPaths: [candidate], comment: "must not persist" });
    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoCloseout(w);
  });

  it("rejects a contract artifact with the wrong resultFileName and accepts the exact contract file", async () => {
    const wrong = await seed({ contract: true });
    const wrongPath = path.join(wrong.stepDir, "wrong.json");
    await writeFile(wrongPath, "{}");
    expect((await invoke(wrong, { artifactPaths: [wrongPath] })).status).toBe(422);
    const nested = path.join(wrong.stepDir, "nested", "result.json");
    await mkdir(path.dirname(nested), { recursive: true });
    await writeFile(nested, "{}");
    expect((await invoke(wrong, { artifactPaths: [nested] })).status).toBe(422);
    await expectNoCloseout(wrong);

    const exact = await seed({ contract: true });
    const exactPath = path.join(exact.stepDir, "result.json");
    await writeFile(exactPath, "{}");
    expect((await invoke(exact, { artifactPaths: [exactPath] })).status).toBe(200);
    expect((await products(exact)).map((row) => row.title)).toEqual(["result.json"]);
  });

  it("falls back to the exact artifact-contract file when artifactPaths is omitted", async () => {
    const w = await seed({ contract: true });
    await writeFile(path.join(w.stepDir, "result.json"), "{}");
    expect((await invoke(w, {})).status).toBe(200);
    expect(await products(w)).toHaveLength(1);
  });

  it.each(["unlinked", "stale"] as const)("rejects a %s heartbeat before completion", async (kind) => {
    const w = await seed();
    await writeFile(path.join(w.stepDir, "report.md"), "sealed");
    await db.update(heartbeatRuns).set(kind === "unlinked" ? { workflowStepRunId: null } : { workflowExecutionGeneration: 1 })
      .where(eq(heartbeatRuns.id, w.heartbeat));
    const result = await invoke(w, { artifactPaths: [path.join(w.stepDir, "report.md")] });
    expect(result.status).toBe(409);
    await expectNoCloseout(w);
    await db.update(heartbeatRuns).set({ workflowStepRunId: w.stepRun, workflowExecutionGeneration: 0 })
      .where(eq(heartbeatRuns.id, w.heartbeat));
    expect((await invoke(w, { artifactPaths: [path.join(w.stepDir, "report.md")] })).status).toBe(200);
    expect(await products(w)).toHaveLength(1);
  });

  it("leaves a non-required step unchanged: closeout completes without auto registration", async () => {
    const w = await seed({ required: false });
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "manual only");
    expect((await invoke(w, { artifactPaths: [artifact] })).status).toBe(200);
    expect(await products(w)).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.id, w.issue)))[0]?.status).toBe("done");
  });

  it("registers all and only multiple declared files without scanning the output directory", async () => {
    const w = await seed();
    const first = path.join(w.stepDir, "first.md");
    const second = path.join(w.stepDir, "second.md");
    await writeFile(first, "one");
    await writeFile(second, "two");
    await writeFile(path.join(w.stepDir, "scratch.md"), "scratch");
    expect((await invoke(w, { artifactPaths: [first, second] })).status).toBe(200);
    expect((await products(w)).map((row) => row.title).sort()).toEqual(["first.md", "second.md"]);
  });

  it("serializes concurrent closeouts into exactly one workProduct", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "race");
    const results = await Promise.all([invoke(w, { artifactPaths: [artifact] }), invoke(w, { artifactPaths: [artifact] })]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(await products(w)).toHaveLength(1);
  });

  it("documents why POST /workflow/complete cannot use the registration helper", async () => {
    expect(Object.keys(workflowIssueCompleteSchema.shape)).toEqual(["comment"]);
  });
});
