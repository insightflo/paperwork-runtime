// server/src/__tests__/cap-override-retry-completion.test.ts
//
// [purpose] Rework 1 (Gate 3, brief rework-findings-delivery item 4) — an over-cap retry must be
//   completable NORMALLY: after the retried producer edits its artifact and re-registers it,
//   workflow completion is accepted (no rework_completion_product_selection_unproven refusal,
//   no "no observable progress" refusal). Everything runs through production code paths:
//   the real queueCapRecovery wake, the real queue claim (resumeQueuedRuns), the real
//   same-path artifact restamp and the real completeWorkflowIssue closeout guard.
// [test isolation] The only execution double is the adapter mock below (never starts a CLI or
//   makes a network request); the mock performs the retried producer's own actions.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, createDb, heartbeatRuns, instanceSettings, issueWorkProducts, issues, workflowDefinitions, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { capOwnerAction, drainHeartbeatRuns, PRODUCER, QA, seedCapExhaustedRun } from "./helpers/cap-override-fixtures.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { dispatchSourceIssueNativeResume } from "../services/workflow/source-issue-native-resume.js";
import { completeWorkflowIssue, registerWorkflowArtifact } from "../services/workflow/agent-api.js";

// The only execution double: never start a CLI/provider or make a network request.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip cap-override retry completion test: ${support.reason ?? "unsupported host"}`);

const stopped = { exitCode: 1, signal: null, timedOut: false, errorMessage: "isolated test stop",
  errorCode: "identity_test_stop", usage: null, provider: "test", model: "test", resultJson: null, runtimeServices: [] };

describeEP("over-cap retry completes normally", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let root: string;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("cap-override-completion-");
    db = createDb(tempDb.connectionString);
    await db.insert(instanceSettings).values({ singletonKey: "default", experimental: { enableHeartbeatFinalizationV1: false } });
    root = await mkdtemp(path.join(os.tmpdir(), "cap-override-completion-"));
  }, 60_000);
  afterAll(async () => {
    if (db) { await waitForHeartbeatExecutionsToDrain(db, 20_000); await drainHeartbeatRuns(db); await db.$client.end({ timeout: 5 }); }
    await tempDb?.cleanup();
    if (root) await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("retried producer edits and re-registers its artifact; completion is accepted", async () => {
    const findings = [{ id: "cap-art-1", summary: "conclusion contradicts the cited table", layer: "artifact" as const }];
    const s = await seedCapExhaustedRun(db, { verdictReason: "The report needs one more focused pass.", verdictFindings: findings });
    // Engine-executable producer in isolation (adapter callback only; cwd = scratch dir).
    await db.update(agents).set({
      adapterConfig: { cwd: root, promptTemplate: "Isolated callback only" },
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
    }).where(eq(agents.id, s.producerAgentId));
    // Downstream selector contract: the QA step selects the producer's document — the structured
    // completion restamp must find exactly this product (the unproven-selection refusal surface).
    await db.update(workflowDefinitions).set({ stepsJson: [
      { id: PRODUCER, name: "Produce artifact", agentId: s.producerAgentId, dependencies: [],
        conditionalDependencies: [{ stepId: QA, when: "qa_request_changes", isBackEdge: true, maxIterations: 1 }],
        description: "Produce the artifact" },
      { id: QA, name: "[QA] Validate the produced artifact", agentId: s.qaAgentId, dependencies: [PRODUCER], description: "QA gate",
        workProductSelectors: { [PRODUCER]: { type: "document", title: "report.json" } } },
    ] }).where(eq(workflowDefinitions.id, s.workflowId));
    // The producer's prior artifact from the pre-retry round; the retry edits this file in place.
    const dir = path.join(root, s.producerIssueId);
    await mkdir(dir);
    const file = path.join(dir, "report.json");
    await writeFile(file, JSON.stringify({ v: 1 }));
    await db.insert(issueWorkProducts).values({ companyId: s.companyId, issueId: s.producerIssueId,
      provider: "local_file", type: "document", title: "report.json", externalId: file, status: "active",
      metadata: { path: file } });

    // 1) Over-cap retry through the REAL queue (no injected wakeFn) — wake stays queued until claimed.
    const outcome = await dispatchSourceIssueNativeResume(db, { companyId: s.companyId,
      issueId: s.producerIssueId, allowBlockedIssue: true, ownerAction: capOwnerAction(s) });
    expect(outcome.kind).toBe("cap_override_applied");

    // 2) The scheduler claims the queued cap-override wake and starts the retried producer run.
    //    The mock performs the producer's own actions: edit the artifact, re-register the same path.
    const retriedRuns: string[] = [];
    adapter.mockReset().mockImplementation(async (input: { runId: string }) => {
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.runId));
      if (run?.issueId !== s.producerIssueId) return stopped; // not the producer's run (e.g. QA refire)
      retriedRuns.push(input.runId);
      await writeFile(file, JSON.stringify({ v: 2, fixed: true })); // the rework change
      const [issue] = await db.select().from(issues).where(eq(issues.id, s.producerIssueId));
      await registerWorkflowArtifact({ db, issue, actor: { actorType: "agent", actorId: s.producerAgentId,
        agentId: s.producerAgentId, runId: input.runId }, data: { path: file, type: "document" } });
      return stopped;
    });
    await heartbeatService(db).resumeQueuedRuns(s.producerAgentId);
    await waitForHeartbeatExecutionsToDrain(db, 20_000);

    // 3) The retried run came from the cap-override wake and carries the rework contract.
    expect(retriedRuns).toHaveLength(1);
    const retriedRunId = retriedRuns[0]!;
    const [retriedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, retriedRunId));
    expect(retriedRun.wakeupRequestId).not.toBeNull();
    expect(retriedRun.workflowStepRunId).toBe(s.producerStepRunId);
    expect(retriedRun.contextSnapshot).toMatchObject({
      paperclipWorkflowReworkContract: { kind: "workflow_qa_rework", producerStepId: PRODUCER },
    });
    // The same-path re-registration re-stamped the prior artifact to the retried run.
    const [product] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.issueId, s.producerIssueId));
    expect(product.createdByRunId).toBe(retriedRunId);
    expect(product.metadata).toMatchObject({ workflowProducer: { heartbeatRunId: retriedRunId, iterationIndex: 2 } });

    // 4) Completion is accepted: the retried producer's final assertion resolves without refusal.
    const [issue] = await db.select().from(issues).where(eq(issues.id, s.producerIssueId));
    const completed = await completeWorkflowIssue({ db, issue, actor: { actorType: "agent",
      actorId: s.producerAgentId, agentId: s.producerAgentId, runId: retriedRunId }, data: {} });
    expect(completed.status).toBe("done");
    // The structured completion restamp re-sealed the downstream-selected product for this run.
    const [sealed] = await db.select().from(issueWorkProducts).where(eq(issueWorkProducts.id, product.id));
    expect(sealed.metadata).toMatchObject({ registeredVia: "workflow_completion", registeredByRunId: retriedRunId });
    await waitForHeartbeatExecutionsToDrain(db, 20_000); // settle any dispatch fired by the completion sync
    await drainHeartbeatRuns(db);
  }, 120_000);
});
