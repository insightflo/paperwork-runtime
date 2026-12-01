// server/src/__tests__/complexity-auto-split-failure-history.test.ts
//
// [auto-split failure-history producer] 공개 수정 계획 제출 경로에서 원본 실행의 structured
//   heartbeat/activity 실패 이력이 sourceStepId 유닛으로 연결되어 bounded split 을 유발하는지 검증한다.
//   자연어 error/stdout 문구는 권위가 아니며 exact machine code/metadata 만 읽는다. 물화는 시작 승인이 아니다.
import "./helpers/workflow-control-node-boundary.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { activityLog, createDb, heartbeatRuns, issues, missionPlanArtifacts, missions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { admittedProducer } from "./helpers/admitted-producer.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  documentSelector, grantSlice1Tool, paqoDefinitionSteps, registerSlice1Tool, slice1Decision,
  slice1PublicationContract, slice1Unit, slice1VerifyContract, slice1World,
} from "./helpers/mission-revision-slice1-world.js";
import { evaluateComplexityAutoSplit } from "../services/missions/complexity-auto-split.js";
import { setWorkflowToolStepExecutor } from "../services/workflow/dag-engine.js";

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: ReturnType<typeof createDb>, root: string;
beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("auto-split-failure-history-");
  db = createDb(temp.connectionString);
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "auto-split-failure-history-")));
  setWorkflowToolStepExecutor(async () => { throw new Error("Unexpected workflow tool step execution in auto-split failure history"); });
}, 60000);
afterAll(async () => {
  setWorkflowToolStepExecutor(null);
  await temp?.cleanup();
  await rm(root, { recursive: true, force: true });
});

type World = Awaited<ReturnType<typeof slice1World>>;
type MaterializedStep = { id: string; sourceStepId?: string; dependencies?: string[]; autoSplitDepth?: number;
  autoSplitNode?: { role?: string; parentStepId?: string; maxParallelism?: number; reason?: string } };

const sourceUnits = () => [
  { id: "collect", title: "Collect sources", dependencies: [] },
  { id: "write", title: "Write report", graphWorkProductRequired: true, dependencies: ["collect"] },
  { id: "check", title: "Check report", type: "qa", dependencies: ["write"] },
  { id: "publish", title: "Publish report", graphWorkProductRequired: true, dependencies: ["check", "write"],
    toolNames: ["local-publish"], toolArgs: { content: "{$steps.write.workProductPath}" } },
  { id: "verify", title: "Verify publication", dependencies: ["publish"], toolNames: ["local-publish-verify"],
    toolArgs: { qaResultPath: "{$steps.publish.workProductPath}" } },
];
const currentTemplateSteps = (agentId: string) => [
  { id: "tpl-collect", name: "Collect", type: "agent", agentId, dependencies: [], graphWorkProductRequired: true },
  { id: "tpl-write", name: "Write", type: "agent", agentId, dependencies: ["tpl-collect"], graphWorkProductRequired: true },
  { id: "tpl-check", name: "Check", type: "qa", agentId, dependencies: ["tpl-write"],
    workProductSelectors: { "tpl-write": documentSelector("report-current.md") } },
  { id: "tpl-publish", name: "Publish", type: "agent", agentId, dependencies: ["tpl-check", "tpl-write"],
    graphWorkProductRequired: true, toolNames: ["local-publish"],
    workProductSelectors: { "tpl-write": documentSelector("report-current.md") },
    toolArgs: { content: "{$steps.tpl-write.workProductPath}" } },
  { id: "tpl-verify", name: "Verify", type: "agent", agentId, dependencies: ["tpl-publish"],
    toolNames: ["local-publish-verify"], toolArgs: { qaResultPath: "{$steps.tpl-publish.workProductPath}" } },
];
const writeSlices = (count: number) => ["outline", "draft", "evidence", "summary", "release", "examples", "glossary"]
  .slice(0, count).map(key => ({ key, title: key }));

async function prepareWorld() {
  const w = await slice1World(db, root, sourceUnits(), currentTemplateSteps);
  const publishTool = await registerSlice1Tool(db, w.companyId, "local-publish", { artifactContract: slice1PublicationContract() });
  const verifyTool = await registerSlice1Tool(db, w.companyId, "local-publish-verify", { artifactContract: slice1VerifyContract() });
  await grantSlice1Tool(db, w.companyId, w.agentId, publishTool.id);
  await grantSlice1Tool(db, w.companyId, w.agentId, verifyTool.id);
  return w;
}

async function writeFailureRows(w: World, mode: "turn_budget" | "no_progress" | "transient_prose") {
  await db.update(missions).set({ status: "active" }).where(eq(missions.id, w.sourceMission.id));
  const [issue] = await db.insert(issues).values({ companyId: w.companyId, missionId: w.sourceMission.id,
    title: "Write failed", status: "blocked", assigneeAgentId: w.agentId }).returning();
  await db.update(workflowRuns).set({ status: "running" }).where(eq(workflowRuns.id, w.sourceRun.id));
  const [stepRun] = await db.insert(workflowStepRuns).values({ workflowRunId: w.sourceRun.id,
    stepId: w.source[1]!.id, issueId: issue!.id, status: "running", startedAt: new Date() }).returning();
  const heartbeatId = randomUUID();
  await admittedProducer(db, { companyId: w.companyId, agentId: w.agentId, issueId: issue!.id,
    stepRunId: stepRun!.id, heartbeatId, status: "failed" });
  await db.update(workflowStepRuns).set({ status: mode === "transient_prose" ? "completed" : "failed" }).where(eq(workflowStepRuns.id, stepRun!.id));
  await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, w.sourceRun.id));
  await db.update(missions).set({ status: "completed" }).where(eq(missions.id, w.sourceMission.id));
  return { issue: issue!, stepRun: stepRun!, heartbeatId };
}

async function recordStructuredFailure(w: World, mode: "turn_budget" | "no_progress" | "transient_prose") {
  const { issue, heartbeatId } = await writeFailureRows(w, mode);
  await db.update(heartbeatRuns).set({
    errorCode: mode === "turn_budget" ? "commandcode_max_turns" : "timeout",
    error: "natural language says turn budget exhausted no_progress_loop but prose is not authority",
    stdoutExcerpt: "turn_budget_exhausted no_progress_loop",
  }).where(eq(heartbeatRuns.id, heartbeatId));
  if (mode === "no_progress") {
    await db.insert(activityLog).values({ companyId: w.companyId, actorType: "system", actorId: "heartbeat",
      action: "issue.no_progress_auto_blocked", entityType: "issue", entityId: issue.id, runId: heartbeatId,
      details: { reason: "consecutive_no_progress", consecutiveNoProgress: 5, autoBlockThreshold: 3 } });
  }
}

function revisionUnits(w: World, splitCount = 3) {
  return [
    slice1Unit(w.agentId, "collect", "Collect sources", { sourceStepId: w.source[0]!.id, dependencies: [] }),
    slice1Unit(w.agentId, "write", "Write report", { sourceStepId: w.source[1]!.id, graphWorkProductRequired: true,
      dependencies: ["collect"], splitCandidates: writeSlices(splitCount) }),
    slice1Unit(w.agentId, "check", "Check report", { type: "qa", sourceStepId: w.source[2]!.id, dependencies: ["write"] }),
    slice1Unit(w.agentId, "publish", "Publish report", { toolNames: ["local-publish"], graphWorkProductRequired: true,
      dependencies: ["check", "write"], workProductSelectors: { write: documentSelector("report-current.md") },
      toolArgs: { content: "{$steps.write.workProductPath}" } }),
    slice1Unit(w.agentId, "verify", "Verify publication", { toolNames: ["local-publish-verify"], dependencies: ["publish"],
      toolArgs: { qaResultPath: "{$steps.publish.workProductPath}" } }),
  ];
}

async function materializeRevision(w: World, splitCount = 3) {
  const units = revisionUnits(w, splitCount);
  const decision = () => slice1Decision(w.revision.id, units, w.delta([
    { unitId: "collect", operation: "rerun", sourceStepId: w.source[0]!.id },
    { unitId: "write", operation: "modify", sourceStepId: w.source[1]!.id, templateStepId: "tpl-write", instructions: "bounded rewrite" },
    { unitId: "check", operation: "rerun", sourceStepId: w.source[2]!.id },
    { unitId: "publish", operation: "rerun" },
    { unitId: "verify", operation: "rerun" },
  ]));
  const first = await w.submit(decision());
  expect(first.status, JSON.stringify(first)).toBe("plan_qa_pending");
  await w.approve(first);
  expect(await w.submit(decision())).toMatchObject({ status: "recorded" });
  return (await paqoDefinitionSteps(db, w.companyId, w.revision.id)) as MaterializedStep[];
}

function splitShape(steps: MaterializedStep[], w: World) {
  const parent = steps.find(step => step.sourceStepId === w.source[1]!.id);
  const slices = steps.filter(step => step.autoSplitNode?.role === "slice" && step.autoSplitNode.parentStepId === parent?.id);
  return { parent, slices };
}

async function persistedWriteUnit(w: World) {
  const plans = await db.select().from(missionPlanArtifacts).where(eq(missionPlanArtifacts.missionId, w.revision.id));
  const plan = plans.sort((a, b) => b.revision - a.revision)[0];
  const units = plan?.refs.selectedExecutionUnits;
  if (!Array.isArray(units)) throw new Error("selectedExecutionUnits missing from persisted mission plan refs");
  const unit = units.find(entry => entry && typeof entry === "object" && !Array.isArray(entry)
    && (entry as Record<string, unknown>).sourceStepId === w.source[1]!.id) as Record<string, unknown> | undefined;
  if (!unit) throw new Error("write source unit missing from persisted mission plan refs");
  return unit;
}

it.each(["turn_budget", "no_progress"] as const)("structured %s history feeds auto-split through public recovery planning", async mode => {
  const w = await prepareWorld();
  await recordStructuredFailure(w, mode);
  const steps = await materializeRevision(w);
  const { parent, slices } = splitShape(steps, w);
  expect(parent).toBeTruthy();
  expect(slices).toHaveLength(3);
  expect(parent!.dependencies).toEqual(slices.map(step => step.id));
  expect(parent!.autoSplitNode).toMatchObject({ role: "synthesis", maxParallelism: 3, reason: "prior_turn_or_progress_failure" });
  const expectedKind = mode === "turn_budget" ? "turn_budget_exhausted" : "no_progress_loop";
  expect(await persistedWriteUnit(w)).toMatchObject({
    turnBudgetExhaustedCount: mode === "turn_budget" ? 1 : 0,
    noProgressLoopCount: mode === "no_progress" ? 1 : 0,
    failureHistory: [{ kind: expectedKind, count: 1, source: "structured_heartbeat_history" }],
  });
  for (const slice of slices) {
    expect(slice.autoSplitDepth).toBe(1);
    expect(slice.sourceStepId).toBeUndefined();
    expect(slice.dependencies).toHaveLength(1); // collect 만 — 3개는 한 wave(cap 3) 안에서 병렬이다.
  }
  expect(await db.select().from(workflowRuns).where(eq(workflowRuns.missionId, w.revision.id))).toEqual([]);
});

it("ignores transient error codes and natural-language turn/no-progress prose", async () => {
  const w = await prepareWorld();
  await recordStructuredFailure(w, "transient_prose");
  const steps = await materializeRevision(w);
  const { parent, slices } = splitShape(steps, w);
  expect(parent).toBeTruthy();
  expect(slices).toEqual([]);
  expect(parent!.autoSplitNode).toBeUndefined();
});

it("keeps depth and six-slice caps closed even when structured failure history exists", () => {
  const base = { id: "write", turnBudgetExhaustedCount: 1, splitCandidates: writeSlices(3) };
  expect(evaluateComplexityAutoSplit({ ...base, splitCandidates: writeSlices(7) }, { enabled: true }))
    .toMatchObject({ shouldSplit: false, reason: "too_many_slices" });
  expect(evaluateComplexityAutoSplit({ ...base, autoSplitDepth: 1, parentSplitKey: "outline" }, { enabled: true }))
    .toMatchObject({ shouldSplit: false, reason: "depth_cap" });
});
