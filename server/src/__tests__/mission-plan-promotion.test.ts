// server/src/__tests__/mission-plan-promotion.test.ts
//
// [파일 목적] S7-2 Stage 1 승격 라우트의 임베디드 PostgreSQL 통합 테스트. 실제 마이그레이션이
//   적용된 DB 위에서 supertest 로 POST /companies/:companyId/missions/:missionId/plan/
//   promote-workflow 를 호출해 (1) marker-bound 완료 미션의 paused 초안 승격(201, 개정 number=1,
//   원본 PAQO 불변), (2) 순차 멱등 재사용(200, 1행), (3) 커스텀 name/description·strict 400,
//   (4) fail-closed 게이트 전 분기(미션 미완료/판정 불충분/표식 무효·supersede/실행 미완료/QA
//   스텝 누락/계획·참조 누락), (5) 404 스코프, (6) 비-board 403, (7) 구형(marker null) 구조화
//   PASS 승인[기록된 설계 결정]을 검증한다. drizzle/@paperwork/db mock 은 쓰지 않는다.
// [시드 근거] mission-superseded-plan-closeout.fixture.ts 와 같은 표준 시드(완료 미션 +
//   mission_plan_artifacts + mission_plan_qa_verdicts + PAQO definition/run)를 쓰되, 승격
//   파이프라인이 PAQO 저장 정규화의 고정점(이미 back-edge·graphWorkProductRequired 를 포함한
//   post-normalization 형태)인 steps 로 물화해 definitionHash 불변을 그대로 검증한다.

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issues,
  missionPlanArtifacts,
  missionPlanQaVerdicts,
  missions,
  workflowDefinitionRevisions,
  workflowDefinitions,
  workflowRuns,
} from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import { missionRoutes } from "../routes/missions.js";
import { computePaqoDefinitionHash } from "../services/workflow/paqo-definition-identity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres plan-promotion tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const boardActor = { type: "board" as const, userId: "local-board", isInstanceAdmin: true, source: "local_implicit" as const };
const agentActor = (companyId: string, agentId: string) => ({ type: "agent" as const, agentId, companyId });

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("mission-plan-promotion-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterEach(async () => {
  await db.delete(activityLog);
  await db.delete(workflowDefinitionRevisions);
  await db.delete(workflowRuns);
  await db.delete(workflowDefinitions);
  await db.delete(missionPlanQaVerdicts);
  await db.delete(missionPlanArtifacts);
  await db.delete(issueComments);
  await db.delete(issues);
  await db.delete(missions);
  await db.delete(agents);
  await db.delete(companies);
});

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

function makeApp(actor: ReturnType<typeof boardActor> | ReturnType<typeof agentActor>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", missionRoutes(db));
  app.use(errorHandler);
  return app;
}

function promote(companyId: string, missionId: string, body: Record<string, unknown> = {}, actor = boardActor) {
  return request(makeApp(actor)).post(`/api/companies/${companyId}/missions/${missionId}/plan/promote-workflow`).send(body);
}

function promotedSteps(agentId: string, withQaStep: boolean) {
  const producer = {
    id: "produce", name: "Produce deliverable", type: "agent", agentId, dependencies: [] as string[],
    graphWorkProductRequired: false,
    conditionalDependencies: [{ stepId: "qa-final", when: "qa_request_changes", isBackEdge: true, maxIterations: 3, allowCapAcceptance: true }],
  };
  const qa = {
    id: "qa-final", name: "[QA] Verify mission result", type: "qa", agentId, dependencies: ["produce"],
    graphWorkProductRequired: false, reviewIntensity: "strict",
    description: "Mission-level PAQO QA. Success criteria: publish the report.",
  };
  return withQaStep ? [producer, qa] : [{ id: "produce", name: "Produce deliverable", type: "agent", agentId, dependencies: [] as string[], graphWorkProductRequired: false }];
}

interface SeedOptions {
  missionStatus?: string;
  planMissing?: boolean;
  paqoRefMissing?: boolean;
  planQaRefMissing?: boolean;
  qaIssueMissing?: boolean;
  marker?: "bound" | "superseded" | "invalid" | "legacy";
  verdict?: "pass" | "request_changes" | null;
  verdictSourceComment?: boolean;
  runStatus?: string;
  withQaStep?: boolean;
}

async function seedPromotionWorld(options: SeedOptions = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const planArtifactId = randomUUID();
  const qaIssueId = randomUUID();
  const workflowId = randomUUID();
  const runId = randomUUID();
  const decisionHash = "b".repeat(64);
  await db.insert(companies).values({ id: companyId, name: "Promotion Co", issuePrefix: `PR${companyId.slice(0, 8)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Promotable mission", description: "Mission description", status: options.missionStatus ?? "completed" });
  const steps = promotedSteps(agentId, options.withQaStep ?? true);
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, missionId, name: "paqo definition", sourceKind: "paqo", definitionHash: "a".repeat(64), stepsJson: steps });
  await db.insert(workflowRuns).values({ id: runId, workflowId, companyId, missionId, status: options.runStatus ?? "completed", triggeredBy: "board" });
  const markerKind = options.marker ?? "bound";
  const binding = markerKind === "legacy" ? null
    : markerKind === "invalid" ? { schemaVersion: 1, kind: "plan_qa_review_binding", unexpected: true }
    : {
      schemaVersion: 1, kind: "plan_qa_review_binding", companyId, missionId, planArtifactId,
      decisionHash, reviewGeneration: 1, manifestRef: { attachmentId: randomUUID(), sha256: "c".repeat(64) },
      inputHash: "d".repeat(64), pinnedAt: new Date().toISOString(),
      supersededAt: markerKind === "superseded" ? new Date().toISOString() : null,
    };
  if (!options.qaIssueMissing) {
    await db.insert(issues).values({ id: qaIssueId, companyId, missionId, title: "[PLAN-QA] Promotable mission", status: "done", originKind: "mission_plan_qa", qualityPlanQaBinding: binding, checkoutRunId: null });
  }
  if (!options.planMissing) {
    await db.insert(missionPlanArtifacts).values({
      id: planArtifactId, companyId, missionId, revision: 1, status: "completed", ownerAgentId: agentId, missionGoal: "goal",
      refs: {
        ...(options.paqoRefMissing ? {} : { paqoWorkflow: { workflowDefinitionId: workflowId, workflowRunId: runId, decisionHash } }),
        ...(options.planQaRefMissing ? {} : { planQa: { issueId: qaIssueId, decisionHash, status: "pass", verdict: "pass" } }),
      },
    });
  }
  if (options.verdict !== null && !options.qaIssueMissing) {
    let sourceCommentId: string | null = null;
    if (options.verdictSourceComment) {
      sourceCommentId = randomUUID();
      await db.insert(issueComments).values({ id: sourceCommentId, companyId, issueId: qaIssueId, authorUserId: "local-board", body: "prose-derived verdict" });
    }
    await db.insert(missionPlanQaVerdicts).values({ companyId, missionId, missionPlanArtifactId: options.planMissing ? null : planArtifactId, planQaIssueId: qaIssueId, decisionHash, verdict: options.verdict ?? "pass", sourceCommentId });
  }
  return { companyId, agentId, missionId, workflowId, runId, qaIssueId, planArtifactId, decisionHash, steps };
}

describeEmbeddedPostgres("mission plan promotion (POST .../plan/promote-workflow)", () => {
  it("promotes a completed marker-bound mission into a paused draft (201, revision 1, source untouched)", async () => {
    const w = await seedPromotionWorld();
    const [sourceBefore] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, w.workflowId));
    const res = await promote(w.companyId, w.missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.reused).toBe(false);
    expect(res.body.sourceWorkflowDefinitionId).toBe(w.workflowId);
    expect(res.body.sourceWorkflowRunId).toBe(w.runId);
    expect(res.body.workflow.status).toBe("paused");
    const [promoted] = await db.select().from(workflowDefinitions)
      .where(and(eq(workflowDefinitions.companyId, w.companyId), eq(workflowDefinitions.sourceKind, "mission_plan_promote")));
    expect(promoted).toMatchObject({ status: "paused", schedule: null, missionId: null, executionMode: "static_dag", sourceKind: "mission_plan_promote" });
    expect(promoted.definitionHash).toBe(computePaqoDefinitionHash(w.steps as never));
    expect(promoted.legacyMetadata).toMatchObject({ promotedFrom: { missionId: w.missionId, workflowDefinitionId: w.workflowId, workflowRunId: w.runId } });
    const [revision] = await db.select().from(workflowDefinitionRevisions).where(eq(workflowDefinitionRevisions.workflowDefinitionId, promoted.id));
    expect(revision).toMatchObject({ number: 1, source: "create", actorUserId: "local-board", actorAgentId: null });
    const [sourceAfter] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, w.workflowId));
    expect(sourceAfter).toEqual(sourceBefore);
    const [activity] = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, w.companyId), eq(activityLog.action, "mission.plan_promoted_workflow")));
    expect(activity?.details).toMatchObject({ missionId: w.missionId, sourceWorkflowDefinitionId: w.workflowId, promotedWorkflowDefinitionId: promoted.id, stepCount: 2, reused: false });
  });

  it("reuses the promoted draft on an identical second POST (200, single promoted row)", async () => {
    const w = await seedPromotionWorld();
    const first = await promote(w.companyId, w.missionId);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await promote(w.companyId, w.missionId);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.workflow.id).toBe(first.body.workflow.id);
    expect(second.body.sourceWorkflowDefinitionId).toBe(w.workflowId);
    const promotedRows = await db.select().from(workflowDefinitions)
      .where(and(eq(workflowDefinitions.companyId, w.companyId), eq(workflowDefinitions.sourceKind, "mission_plan_promote")));
    expect(promotedRows).toHaveLength(1);
  });

  it("applies custom name/description and rejects unknown body keys with 400", async () => {
    const w = await seedPromotionWorld();
    const res = await promote(w.companyId, w.missionId, { name: "Weekly digest", description: "Recurring digest flow" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.workflow.name).toBe("Weekly digest");
    expect(res.body.workflow.description).toBe("Recurring digest flow");
    const rejected = await promote(w.companyId, w.missionId, { unexpected: true });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("Validation error");
  });

  it.each([
    ["mission still active", { missionStatus: "active" }, 409, "mission_not_completed"],
    ["mission cancelled", { missionStatus: "cancelled" }, 409, "mission_not_completed"],
    ["latest plan artifact missing", { planMissing: true }, 409, "mission_plan_promote_plan_missing"],
    ["refs.paqoWorkflow missing", { paqoRefMissing: true }, 409, "mission_plan_promote_paqo_ref_missing"],
    ["refs.planQa missing", { planQaRefMissing: true }, 409, "mission_plan_promote_plan_qa_ref_missing"],
    ["plan-QA issue row missing", { qaIssueMissing: true }, 409, "mission_plan_promote_plan_qa_issue_missing"],
    ["request_changes verdict", { verdict: "request_changes" }, 409, "quality_plan_qa_verdict_missing"],
    ["missing verdict row", { verdict: null }, 409, "quality_plan_qa_verdict_missing"],
    ["prose-derived verdict", { verdictSourceComment: true }, 409, "quality_plan_qa_verdict_missing"],
    ["superseded review marker", { marker: "superseded" }, 409, "quality_plan_qa_binding_superseded"],
    ["unparsable review marker", { marker: "invalid" }, 409, "quality_plan_qa_binding_invalid"],
    ["failed PAQO run", { runStatus: "failed" }, 409, "mission_plan_promote_paqo_run_not_completed"],
    ["steps without a qa step", { withQaStep: false }, 422, "mission_plan_promote_steps_missing_qa"],
  ])("%s rejects promotion before any creation", async (_name, options, status, code) => {
    const w = await seedPromotionWorld(options);
    const res = await promote(w.companyId, w.missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(status);
    expect(res.body.error).toBe(code);
    expect(await db.select().from(workflowDefinitions)
      .where(and(eq(workflowDefinitions.companyId, w.companyId), eq(workflowDefinitions.sourceKind, "mission_plan_promote")))).toHaveLength(0);
  });

  it("returns 404 for unknown mission ids and cross-company mission ids", async () => {
    const w = await seedPromotionWorld();
    const other = await seedPromotionWorld();
    const unknown = await promote(w.companyId, randomUUID());
    expect(unknown.status).toBe(404);
    const cross = await promote(w.companyId, other.missionId);
    expect(cross.status).toBe(404);
  });

  it("rejects a non-board agent caller with 403", async () => {
    const w = await seedPromotionWorld();
    const res = await promote(w.companyId, w.missionId, {}, agentActor(w.companyId, w.agentId));
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Board access required");
  });

  it("accepts a legacy marker-null review when a structured pass verdict exists (recorded decision)", async () => {
    const w = await seedPromotionWorld({ marker: "legacy" });
    const res = await promote(w.companyId, w.missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.reused).toBe(false);
  });
});
