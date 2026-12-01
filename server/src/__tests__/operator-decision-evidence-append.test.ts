import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, issues, missions, operatorDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const definition = {
  options: [],
  actions: [{ id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false }],
  selection: null,
  comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
  approvedScope: [], forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    symptom: "자동 진행이 멈췄습니다.",
    decisionSubject: "멈춘 미션의 방향 승인 여부",
    evidence: [{ label: "오너 결정 요청", href: "/issues/fixture", location: "이슈 본문" }],
    interpretation: "사람이 방향을 고르면 오너가 그 지시를 따릅니다.",
    impact: { ifApproved: "선택한 방향으로 진행합니다.", ifRejected: "요청이 반려됩니다.", ifWrong: "잘못된 방향으로 진행할 수 있습니다." },
    unresolvedFacts: [], questions: ["승인할까요?"], recommendedNextStep: "근거를 확인하고 선택하세요.", requiredReviewer: "human-operator",
  },
};
const evidencePayload = {
  kind: "run_fact",
  summary: "새 로그에서 quota 초과가 확인됐습니다",
  refIds: ["issue:RES-13336", "run:run-1"],
};

describeDb("operator decision owner evidence append", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("operator-evidence-append-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function world() {
    const ids = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(), issueId: randomUUID() };
    await db.insert(companies).values({ id: ids.companyId, name: "Evidence", issuePrefix: `E${ids.companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: ids.agentId, companyId: ids.companyId, name: "Owner" });
    await db.insert(missions).values({ id: ids.missionId, companyId: ids.companyId, ownerAgentId: ids.agentId, title: "Mission", status: "active" });
    await db.insert(issues).values({ id: ids.issueId, companyId: ids.companyId, missionId: ids.missionId, title: "Owner action", status: "in_progress", assigneeAgentId: ids.agentId });
    const created = await operatorDecisionWriteService(db).create(ids.companyId, {
      schemaVersion: 1, requestKey: `evidence-${randomUUID()}`, priority: "high", interactionType: "action",
      title: "사람 결정 승인 요청", description: "근거를 확인해 주세요", sourceType: "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: { missionId: ids.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
      definition, issueId: ids.issueId, continuationMode: "none",
    }, { type: "agent", id: ids.agentId });
    return { ...ids, cardId: created.decision.id };
  }
  function app(companyId: string, agentId: string) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = { type: "agent", agentId, companyId, runId: randomUUID() }; next(); });
    server.use("/api", operatorDecisionRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const postEvidence = (w: Awaited<ReturnType<typeof world>>, body: unknown, missionId = w.missionId) =>
    request(app(w.companyId, w.agentId)).post(`/api/operator-decisions/${w.cardId}/evidence`).send({ missionId, evidence: body });

  it("appends structured evidence to the same pending card and re-derives its symptom", async () => {
    const w = await world();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await postEvidence(w, evidencePayload);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ applied: true, evidenceCount: 1, decision: { id: w.cardId, status: "pending" } });
    const decision = res.body.data.decision;
    expect(decision.definition.humanReview.symptom).toContain(evidencePayload.summary);
    expect(decision.sourceContext.missionOwnerHumanInput).toMatchObject({ evidenceCount: 1 });
    expect(decision.sourceContext.missionOwnerHumanInput.evidenceAppends).toHaveLength(1);
    expect(decision.updatedAt).not.toBe(decision.createdAt);
    const audits = await db.select().from(activityLog).where(eq(activityLog.entityId, w.cardId));
    expect(audits.map((row) => row.action)).toContain("operator_decision.evidence_appended");
  });

  it("treats an identical append as a no-op 200 without bumping count, timestamp, or audit", async () => {
    const w = await world();
    const first = await postEvidence(w, evidencePayload);
    expect(first.status).toBe(200);
    const second = await postEvidence(w, evidencePayload);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.data).toMatchObject({ applied: false, evidenceCount: 1, decision: { id: w.cardId } });
    expect(second.body.data.decision.updatedAt).toBe(first.body.data.decision.updatedAt);
    const audits = await db.select().from(activityLog).where(eq(activityLog.entityId, w.cardId));
    expect(audits.filter((row) => row.action === "operator_decision.evidence_appended")).toHaveLength(1);
  });

  it("rejects evidence addressed to another mission with 409", async () => {
    const w = await world();
    const res = await postEvidence(w, evidencePayload, randomUUID());
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    const [stored] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, w.cardId));
    expect(stored?.sourceContext.missionOwnerHumanInput?.evidenceAppends ?? []).toHaveLength(0);
  });

  it("rejects an append after the card is answered with 409", async () => {
    const w = await world();
    await operatorDecisionWriteService(db).resolve(w.cardId, { actionId: "hold", selectedOptionIds: [], comment: null }, "board-user");
    const res = await postEvidence(w, evidencePayload);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
  });
});
