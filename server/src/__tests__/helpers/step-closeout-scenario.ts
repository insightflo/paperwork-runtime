import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agentWakeupRequests,
  agents,
  companies,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  issues,
  missions,
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import type { createDb } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import { executeStepCloseoutTool } from "../../services/workflow/step-closeout-tool.js";

type TestDb = ReturnType<typeof createDb>;

export const STEP_CLOSEOUT_CONTRACT = {
  role: "qa",
  resultFileName: "result.json",
  resultSchemaVersion: "qa.result.v1",
  resultAdapter: "generic",
  inputParams: {},
  deploymentFiles: ["result.json"],
  inputEnvelopeVersion: "qa.input.v1",
};

export async function seedStepCloseoutWorld(
  db: TestDb,
  tempDirs: Set<string>,
  options: { required?: boolean; contract?: boolean } = {},
) {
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
    adapterType: "builtin", adapterConfig: { artifactContract: STEP_CLOSEOUT_CONTRACT } });
  const stepDir = path.join(root, "missions", ids.mission, "runs", ids.run, "steps", "produce");
  await mkdir(stepDir, { recursive: true });
  return { ...ids, root, stepDir, issueIdentifier: `${prefix}-1` };
}

export type StepCloseoutWorld = Awaited<ReturnType<typeof seedStepCloseoutWorld>>;

export function invokeStepCloseout(db: TestDb, w: StepCloseoutWorld, parameters: Record<string, unknown>) {
  return executeStepCloseoutTool({
    db, companyId: w.company, agentId: w.agent, heartbeatRunId: w.heartbeat, issueId: w.issue,
    toolName: "step-closeout", parameters,
  });
}

export function stepCloseoutProducts(db: TestDb, w: StepCloseoutWorld) {
  return db.select().from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.companyId, w.company), eq(issueWorkProducts.issueId, w.issue)));
}

export async function expectNoStepCloseout(db: TestDb, w: StepCloseoutWorld) {
  expect((await db.select().from(issues).where(eq(issues.id, w.issue)))[0]?.status).toBe("in_progress");
  expect((await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, w.stepRun)))[0]?.status).toBe("running");
  expect(await stepCloseoutProducts(db, w)).toHaveLength(0);
  expect(await db.select().from(issueComments).where(eq(issueComments.issueId, w.issue))).toHaveLength(0);
}
