import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentToolGrants, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, issueWorkProducts,
  missions, toolDefinitions, workflowDefinitions, workflowRuns, workflowStepOutputBindings, workflowStepRuns,
  workflowTerminalDecisions, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { executeCoreWorkflowTool } from "../services/workflow/core-tool-executor.js";
import { completeWorkflowToolStepFromResult, setWorkflowToolStepExecutor, syncWorkflowRunState } from "../services/workflow/dag-engine.js";
import { workProductService } from "../services/work-products.js";
import { observeQaCorrectionSources } from "../services/workflow/control-flow/qa-correction-source-bytes.js";
import { hasExactSelectorWorkProduct, isWorkProductTypeCompatible, matchesSelectorWorkProduct,
  workProductTypeFallback } from "../services/workflow/workproduct-type-compat.js";
import { createFrozenRun } from "./helpers/workflow-frozen-execution-fixture.js";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { changeCommitSelector, makeCommitPrior, makeCommitSource } from "./qa-correction-commit-fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
const ORIGINAL = '{"report":"original"}', FIXED = '{"report":"fixed"   }';
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const TITLE = "content.json";
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("fixture row missing");
  return value;
}

describe("workproduct-type-compat pure helpers", () => {
  it("falls back only between document and artifact, never through prototype keys", () => {
    expect(workProductTypeFallback("document")).toBe("artifact");
    expect(workProductTypeFallback("artifact")).toBe("document");
    for (const key of ["file", "url", "", "toString", "constructor", "__proto__"]) expect(workProductTypeFallback(key)).toBeUndefined();
  });
  it("accepts exact and document<->artifact types and fails closed otherwise", () => {
    expect(isWorkProductTypeCompatible("file", "file")).toBe(true);
    expect(isWorkProductTypeCompatible("document", "artifact")).toBe(true);
    expect(isWorkProductTypeCompatible("artifact", "document")).toBe(true);
    for (const [a, b] of [["document", "file"], ["file", "document"], ["url", "artifact"], ["toString", "toString2"],
      ["constructor", "document"], ["__proto__", "artifact"], ["document", ""]]) expect(isWorkProductTypeCompatible(a!, b!)).toBe(false);
  });
  it("consults exactMatchWins only for an unpinned fallback and fails closed on title mismatch", async () => {
    let calls = 0;
    const wins = (value: boolean) => async () => { calls++; return value; };
    const product = { type: "artifact", title: TITLE };
    expect(await matchesSelectorWorkProduct({ type: "artifact", title: TITLE }, product, { exactMatchWins: wins(true) })).toBe(true);
    expect(await matchesSelectorWorkProduct({ type: "document", title: TITLE }, product, { exactMatchWins: wins(true), pinnedMatch: true })).toBe(true);
    expect(calls).toBe(0);
    expect(await matchesSelectorWorkProduct({ type: "document", title: TITLE }, product, { exactMatchWins: wins(false) })).toBe(true);
    expect(await matchesSelectorWorkProduct({ type: "document", title: TITLE }, product, { exactMatchWins: wins(true) })).toBe(false);
    expect(calls).toBe(2);
    expect(await matchesSelectorWorkProduct({ type: "document", title: "other" }, product, { exactMatchWins: wins(false) })).toBe(false);
    expect(await matchesSelectorWorkProduct({ type: "document", title: TITLE }, { type: "file", title: TITLE }, { exactMatchWins: wins(false) })).toBe(false);
    expect(await matchesSelectorWorkProduct(null, product, { exactMatchWins: wins(false) })).toBe(false);
    expect(calls).toBe(2);
  });
  it("treats an incomplete scope as an existing exact row without touching the database", async () => {
    const poisoned = { select: () => { throw new Error("must not query"); } } as unknown as Pick<Db, "select">;
    const scope = { companyId: "c", issueId: "i", type: "document", title: TITLE, status: "active" as const };
    for (const broken of [{ companyId: "" }, { issueId: "" }, { type: "" }, { title: "" }]) {
      expect(await hasExactSelectorWorkProduct(poisoned, { ...scope, ...broken })).toBe(true);
    }
  });
});

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
const roots: string[] = [];

describeEP("document/artifact compat gates on one embedded PostgreSQL cluster", () => {
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("wp-type-compat-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => {
    setWorkflowToolStepExecutor(null);
    await db.$client.end({ timeout: 5 });
    await temp?.cleanup();
    for (const root of roots) {
      try { execFileSync("chmod", ["-R", "u+w", root]); } catch { /* already removed */ }
      await rm(root, { recursive: true, force: true });
    }
  });

  type Kind = "adopt" | "promote";
  async function seed(kind: Kind, base: "document" | "artifact" = "document") {
    const [companyId, ownerAgentId, missionId, workflowId, sourceIssueId, ownerIssueId, unblockIssueId, producerHb, hb] =
      Array.from({ length: 9 }, () => randomUUID()) as string[] & { length: 9 };
    const adopt = kind === "adopt";
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "wp-compat-files-"))); roots.push(root);
    const file = path.join(root, TITLE); await writeFile(file, ORIGINAL);
    await db.insert(companies).values({ id: companyId, name: "Compat", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, title: "Compat", ownerAgentId, status: "active" });
    await db.insert(issues).values([
      { id: sourceIssueId, companyId, missionId, title: "Report", originKind: "workflow_execution", status: "done" },
      { id: ownerIssueId, companyId, missionId, title: "Recovery", originKind: "mission_main_executor_unblock",
        originId: sourceIssueId, assigneeAgentId: ownerAgentId, status: "done" },
      ...(adopt ? [] : [{ id: unblockIssueId, companyId, missionId, title: "Unblock", originKind: "mission_main_executor_unblock",
        originId: sourceIssueId, assigneeAgentId: ownerAgentId, status: "done" }]),
    ]);
    await db.insert(heartbeatRuns).values([{ id: hb, companyId, agentId: ownerAgentId, issueId: ownerIssueId, status: "succeeded" },
      ...(adopt ? [] : [{ id: producerHb, companyId, agentId: ownerAgentId, issueId: unblockIssueId, status: "succeeded" }])]);
    const script = path.join(root, "inspect.mjs");
    await writeFile(script, "import fs from 'node:fs';const f=process.argv[process.argv.indexOf('--report-path')+1];console.log(JSON.stringify({report:JSON.parse(fs.readFileSync(f,'utf8')).report}));");
    const tools = await db.insert(toolDefinitions).values([
      { companyId, name: "mission_owner_execute", adapterType: "builtin", adapterConfig: { kind: "mission-owner-execute" } },
      { companyId, name: "inspect-report", adapterType: "builtin", adapterConfig: { command: `${process.execPath} ${script}` } },
    ]).returning();
    await db.insert(agentToolGrants).values(tools.map(t => ({ companyId, agentId: ownerAgentId, toolId: t.id, grantedBy: "test" })));
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "Compat", stepsJson: [
      { id: "report", name: "Report", type: "agent", agentId: ownerAgentId, dependencies: [] },
      { id: "inspect", name: "Inspect", type: "tool", agentId: "", toolNames: ["inspect-report"], dependencies: ["report"],
        toolArgs: { reportPath: "{$steps.report.workProductPath}" }, workProductSelectors: { report: { type: base, title: TITLE } } },
    ] });
    const run = await createFrozenRun(db, { companyId, workflowId, missionId });
    await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, run.id));
    const [producer] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "report", issueId: sourceIssueId, status: "completed" }).returning();
    let product;
    if (adopt) {
      const admission = await admittedProducer(db, { companyId, agentId: ownerAgentId, issueId: sourceIssueId, stepRunId: must(producer).id, heartbeatId: producerHb });
      await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, admission.wakeId));
      product = must(await workProductService(db).createForIssue(sourceIssueId, companyId, { type: base, title: TITLE,
        provider: "local_file", status: "active", metadata: { path: file }, createdByRunId: producerHb }));
      await db.update(workflowStepRuns).set({ executionGeneration: 3 }).where(eq(workflowStepRuns.id, must(producer).id));
      await writeFile(file, FIXED);
    } else {
      product = must((await db.insert(issueWorkProducts).values({ companyId, issueId: sourceIssueId, type: base, title: TITLE,
        provider: "local_file", status: "active", createdByRunId: producerHb, metadata: { path: file, workflowProducer: {
          schemaVersion: "workflow.delegated-work-product-producer.v1", kind: "mission_owner_unblock_source", companyId, missionId,
          sourceIssueId, delegatedFromIssueId: unblockIssueId, heartbeatRunId: producerHb, executionGeneration: null } } }).returning())[0]);
    }
    const [consumer] = await db.insert(workflowStepRuns).values({ workflowRunId: run.id, stepId: "inspect", status: "pending",
      ...(adopt ? { executionGeneration: 3 } : {}) }).returning();
    setWorkflowToolStepExecutor(async r => {
      const result = await executeCoreWorkflowTool({ db, companyId: r.companyId, agentId: r.agentId, toolName: r.toolName,
        parameters: r.args ?? {}, requestId: r.requestId, workflowRunId: r.workflowRunId, stepRunId: r.stepRunId, stepId: r.stepId });
      await completeWorkflowToolStepFromResult(db, { companyId: r.companyId, workflowRunId: r.workflowRunId, stepRunId: r.stepRunId,
        stepId: r.stepId, requestId: r.requestId, toolName: r.toolName, success: result.status === 200, data: result.body.data,
        stdout: result.body.content ?? "", error: result.body.error });
      return { accepted: true };
    });
    await syncWorkflowRunState(db, run.id);
    const failed = must((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, must(consumer).id)))[0]);
    expect(failed.status).toBe("failed");
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, run.id));
    const failedRun = must((await db.select().from(workflowRuns).where(eq(workflowRuns.id, run.id)))[0]);
    const decisions = await db.select().from(workflowTerminalDecisions).where(eq(workflowTerminalDecisions.workflowRunId, run.id));
    if (!decisions.length) await db.insert(workflowTerminalDecisions).values({ companyId, workflowRunId: run.id,
      decidedAuthorityVersion: failedRun.dispatchAuthorityVersion, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "stuck_diagnostic", origin: "reconciler" });
    const target = { kind: "tool_step" as const, workflowRunId: run.id, stepRunId: failed.id,
      expectedAuthorityVersion: failedRun.dispatchAuthorityVersion, expectedExecutionGeneration: failed.executionGeneration,
      failedDispatchRequestId: failed.lastDispatchRequestId };
    const action = adopt
      ? { operation: "adopt_producer_edits" as const, productId: product.id, producerStepId: "report", target,
        attestation: { sha256: sha256(FIXED), byteSize: Buffer.byteLength(FIXED) } }
      : { operation: "promote_unblock_product" as const, productId: product.id, producerStepId: "report", target };
    const body = { schemaVersion: 1 as const, missionId, ownerActionIssueId: ownerIssueId, actionRequestId: randomUUID(),
      expectedIntentEventId: null, ownerDecisionEventId: null, action };
    return { companyId, sourceIssueId, run, consumer: failed, product,
      call: () => executeCoreWorkflowTool({ db, companyId, agentId: ownerAgentId, heartbeatRunId: hb,
        toolName: "mission_owner_execute", requestId: randomUUID(), parameters: body }) };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const retype = (s: Seed, type: string) => db.update(issueWorkProducts).set({ type }).where(eq(issueWorkProducts.id, s.product.id));
  const sibling = (s: Seed, type: string, status: string, title = TITLE) => db.insert(issueWorkProducts).values({
    companyId: s.companyId, issueId: s.sourceIssueId, type, title, provider: "local_file", status });
  const pin = (s: Seed) => db.insert(workflowStepOutputBindings).values({ companyId: s.companyId, workflowRunId: s.run.id,
    consumerStepRunId: s.consumer.id, referencedStepId: "report", workProductId: s.product.id });
  const refused = (result: Awaited<ReturnType<Seed["call"]>>, reason: string) => {
    expect(result.status, JSON.stringify(result.body)).toBe(409);
    expect(JSON.stringify(result.body)).toContain(reason);
  };
  const succeeded = (result: Awaited<ReturnType<Seed["call"]>>) => expect(result.status, JSON.stringify(result.body)).toBe(200);

  describe("executeOwnerAdoptProducerEdits", () => {
    const reason = "adopt_edits_not_consumer_input";
    it("adopts an unpinned selector document over an artifact product with zero exact rows", async () => {
      const s = await seed("adopt"); await retype(s, "artifact");
      succeeded(await s.call());
    }, 60_000);
    it("adopts the reverse direction: selector artifact over a document product", async () => {
      const s = await seed("adopt", "artifact"); await retype(s, "document");
      succeeded(await s.call());
    }, 60_000);
    it("accepts a pinned fallback product even when an exact sibling exists", async () => {
      const s = await seed("adopt"); await retype(s, "artifact");
      await pin(s); await sibling(s, "document", "active");
      succeeded(await s.call());
    }, 60_000);
    it.each(["active", "draft"])("rejects an unpinned fallback shadowed by an exact %s sibling", async status => {
      const s = await seed("adopt"); await retype(s, "artifact"); await sibling(s, "document", status);
      refused(await s.call(), reason);
    }, 60_000);
    it("does not let an archived exact sibling block the fallback", async () => {
      const s = await seed("adopt"); await retype(s, "artifact"); await sibling(s, "document", "archived");
      succeeded(await s.call());
    }, 60_000);
    it("rejects a non-fallback product type", async () => {
      const s = await seed("adopt"); await retype(s, "file");
      refused(await s.call(), reason);
    }, 60_000);
  });

  describe("executeOwnerUnblockPromotion", () => {
    const reason = "unblock_product_not_consumer_input";
    it("promotes an unpinned selector document over a delegated artifact product with zero exact rows", async () => {
      const s = await seed("promote"); await retype(s, "artifact");
      succeeded(await s.call());
      const [row] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, s.product.id));
      expect(must(row).metadata).toHaveProperty("workflowProducerPromotion");
    }, 60_000);
    it("rejects an unpinned fallback shadowed by an exact active sibling", async () => {
      const s = await seed("promote"); await retype(s, "artifact"); await sibling(s, "document", "active");
      refused(await s.call(), reason);
    }, 60_000);
  });

  describe("observeQaCorrectionSources prior_correction", () => {
    async function priorCase() {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "wp-compat-qa-"))); roots.push(root);
      const s = await makeCommitPrior(await makeCommitSource(db, root));
      await db.update(issueWorkProducts).set({ type: "document" }).where(eq(issueWorkProducts.id, s.productId));
      await changeCommitSelector(s, { type: "artifact", title: "report" });
      return s;
    }
    const addArtifact = (s: Awaited<ReturnType<typeof priorCase>>, status: string) => db.insert(issueWorkProducts).values({
      companyId: s.p.companyId, issueId: s.p.producer.issueId, type: "artifact", title: "report", provider: "local_file", status });
    it("accepts selector artifact over a document source product when no active artifact row exists", async () => {
      const s = await priorCase();
      await expect(observeQaCorrectionSources(db, s.p)).resolves.toBeDefined();
    }, 60_000);
    it("rejects when an exact active artifact sibling exists", async () => {
      const s = await priorCase(); await addArtifact(s, "active");
      await expect(observeQaCorrectionSources(db, s.p)).rejects.toThrow("qa_correction_source");
    }, 60_000);
    it.each(["draft", "archived"])("does not let a %s artifact sibling block the fallback", async status => {
      const s = await priorCase(); await addArtifact(s, status);
      await expect(observeQaCorrectionSources(db, s.p)).resolves.toBeDefined();
    }, 60_000);
  });
});
