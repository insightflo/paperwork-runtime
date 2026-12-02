import { expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { issues, toolDefinitions, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { database, fixture } from "./helpers/qa-receipt-fixture.js";
import { completeWorkflowToolStepFromResult, syncWorkflowRunState, type WorkflowStep } from "../services/workflow/dag-engine.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";

// Exercise the real child/FD, verifier, completion, persistence, and loop-driver paths;
// only unrelated agent execution is sealed.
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

function readRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

it("canonical rejection checks persist and render as mechanical rework feedback", async () => {
  const f = await fixture(), db = database();
  const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, f.runId));
  const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId));
  const steps = (definition.stepsJson as WorkflowStep[]).map(step => step.id === "write"
    ? { ...step, graphWorkProductRequired: true }
    : { ...step, qaType: "action" as const,
      toolArtifactContract: { role: "qa" as const, schemaVersion: "workflow.qa-result.v1", inputStepId: "write" } });
  await db.update(workflowDefinitions).set({ stepsJson: steps }).where(eq(workflowDefinitions.id, definition.id));
  const producerCompletedAt = new Date(Date.now() - 1000);
  await db.update(workflowStepRuns).set({ completedAt: producerCompletedAt }).where(and(
    eq(workflowStepRuns.workflowRunId, f.runId), eq(workflowStepRuns.stepId, "write")));
  const [producerBefore] = await db.select().from(workflowStepRuns).where(and(
    eq(workflowStepRuns.workflowRunId, f.runId), eq(workflowStepRuns.stepId, "write")));
  await db.update(issues).set({ assigneeAgentId: steps[0]!.agentId, completedAt: producerCompletedAt })
    .where(eq(issues.id, producerBefore.issueId!));

  const artifactContract = { ...f.adapterConfig.artifactContract, resultSchemaVersion: "workflow.qa-result.v1",
    resultAdapter: "generic" as const, resultFileName: "inspection.json" };
  const adapterConfig = { ...f.adapterConfig, artifactContract };
  const script = path.join(adapterConfig.workingDirectory, artifactContract.deploymentFiles[0]);
  await writeFile(script, `import fs from 'node:fs';
const v=JSON.parse(fs.readFileSync(0,'utf8'));
fs.writeFileSync(4,JSON.stringify({schemaVersion:'workflow.qa-result.v1',ok:false,
checks:[{id:'brand-check',ok:false,detail:'missing H1'},{id:'json-valid',ok:true}],
inputDigest:{mode:'content',sha256:v.content.sha256},assetManifest:v.assets.map(({fileName,sha256,byteSize})=>({fileName,sha256,byteSize}))}));
console.log('diagnostic stdout is not feedback authority');`);
  await db.update(toolDefinitions).set({ adapterConfig }).where(eq(toolDefinitions.id, f.toolId));
  await db.update(workflowStepRuns).set({ metadata: { artifactExecution: freezeArtifactAttempt({ adapterConfig,
    step: steps[1]!, executionGeneration: 2, requestId: f.requestId }) } }).where(eq(workflowStepRuns.id, f.qaId));

  const result = await f.invoke();
  expect(result.status, JSON.stringify(result.body)).toBe(500);
  expect(result.body.error).toBe("qa_artifact_verdict_failed");
  expect(result.body.data).toMatchObject({ checks: [
    { id: "brand-check", ok: false, detail: "missing H1" },
    { id: "json-valid", ok: true },
  ] });

  await completeWorkflowToolStepFromResult(db, { companyId: f.companyId, workflowRunId: f.runId,
    stepRunId: f.qaId, stepId: "qa", requestId: f.requestId, toolName: "local-qa",
    success: false, stdout: result.body.content, data: result.body.data,
    error: result.body.error, stderr: result.body.stderr, toolArtifactReceipt: result.toolArtifactReceipt });
  const [qaAfterCompletion] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, f.qaId));
  expect(readRecord(readRecord(readRecord(qaAfterCompletion.metadata).toolResult).data).checks).toEqual([
    { id: "brand-check", ok: false, detail: "missing H1" },
    { id: "json-valid", ok: true },
  ]);

  // Persistence is observed before the mechanical requeue deliberately clears the failed QA attempt.
  // Activating the same production back-edge then makes loop-driver consume that durable toolResult.
  const reworkSteps = steps.map(step => step.id === "write" ? { ...step, conditionalDependencies: [
    { stepId: "qa", when: "qa_request_changes" as const, isBackEdge: true, maxIterations: 2 }] } : step);
  await db.update(workflowDefinitions).set({ stepsJson: reworkSteps }).where(eq(workflowDefinitions.id, definition.id));
  await syncWorkflowRunState(db, f.runId);
  const rows = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, f.runId));
  const producer = rows.find(row => row.stepId === "write")!;
  expect(producer.iterationIndex).toBe(producerBefore.iterationIndex + 1);
  const feedbacks = readRecord(readRecord(producer.metadata).workflowReworkContract).qaFeedbacks;
  const feedback = (feedbacks as Array<{ feedback?: unknown }>)[0]?.feedback;
  expect(typeof feedback).toBe("string");
  expect(feedback).toContain("brand-check: missing H1");
  expect(feedback).not.toContain("Failing checks: tool checks failed");
  expect(feedback).not.toContain("json-valid");
}, 20000);
