import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, createDb, issueComments, issues, missions,
  operatorDecisionContinuations, operatorDecisions, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { errorHandler } from "../middleware/index.js";
import { activityRoutes } from "../routes/activity.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip owner-choice-card read db tests: ${support.reason ?? "unsupported"}`);

const choicePayload = () => ({
  decisionKind: "choice",
  decisionPoint: "topic_selection",
  prompt: "이번 스프린트 주제를 선택해 주세요.",
  options: [
    { id: "topic-alpha", label: "주제 알파", summary: "리서치를 먼저 진행한다" },
    { id: "topic-beta", label: "주제 베타", summary: "출시 준비를 시작한다", recommended: true },
  ],
  autoAdvanceProposal: { defaultOptionId: "topic-beta", safe: true, rationale: "권장안이며 되돌릴 수 있습니다." },
});

// [mission 정체성 2026-11-24] 대소문자만 다른 mission 표기가 카드를 가리지 않는지 검증하기 위한
//   비-choice(일반 action) 카드 정의. 같은 미션의 비-choice 행이 결과에 섞이지 않는지도 본다.
const nonChoiceDefinition = {
  options: [],
  actions: [{ id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false }],
  selection: null,
  comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
  approvedScope: [],
  forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Hold this work?",
    evidence: [{ label: "Decision request", href: "/operator-decisions/fixture", location: "Decision fixture > request" }],
    interpretation: "The operator is choosing whether this fixture work should remain stopped.",
    impact: { ifApproved: "The action is recorded.", ifRejected: "The alternate action is recorded.", ifWrong: "Wrong state could be retained." },
    unresolvedFacts: [],
    questions: ["Does the requested action match the linked work?"],
    recommendedNextStep: "Review the request and choose one action.",
    requiredReviewer: "Human Operator",
  },
};

describeDb("owner choice card read route (embedded pg)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let ownerAgentId: string;
  let missionId: string;
  let otherMissionId: string;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-choice-card-read-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  beforeEach(async () => {
    for (const table of [activityLog, operatorDecisionContinuations, operatorDecisions,
      issueComments, issues, missions, agents, companies]) {
      await db.delete(table);
    }
    companyId = randomUUID();
    ownerAgentId = randomUUID();
    missionId = randomUUID();
    otherMissionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "ChoiceReadCo", issuePrefix: `C${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner" });
    await db.insert(missions).values([
      { id: missionId, companyId, ownerAgentId, title: "Choice mission", status: "active" },
      { id: otherMissionId, companyId, ownerAgentId, title: "Other mission", status: "active" },
    ]);
  });

  const boardActor = (companyIds = [companyId]) => ({
    type: "board" as const,
    userId: "board-1",
    source: "session" as const,
    isInstanceAdmin: false,
    companyIds,
  });
  const agentActor = () => ({ type: "agent" as const, agentId: ownerAgentId, companyId, runId: null });

  function app(actor: unknown) {
    const instance = express();
    instance.use(express.json());
    instance.use((req, _res, next) => {
      req.actor = actor as Express.Request["actor"];
      next();
    });
    instance.use("/api", activityRoutes(db));
    instance.use(errorHandler);
    return instance;
  }

  const getCards = (actor: unknown, targetMissionId = missionId) =>
    request(app(actor)).get(`/api/companies/${companyId}/missions/${targetMissionId}/owner-choice-cards`);

  const emitCard = (targetMissionId = missionId, requestKey = `moc-read:${randomUUID()}`) =>
    emitMissionOwnerChoiceCard(db, {
      companyId,
      missionId: targetMissionId,
      actor: { type: "agent", id: ownerAgentId },
      requestKey,
      payload: choicePayload(),
    });

  it("returns an empty data list for an existing mission with no pending choice card", async () => {
    const res = await getCards(boardActor());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ data: [] });
  });

  it("returns the pending choice card for the requested mission with its options", async () => {
    const { decision } = await emitCard();
    await emitCard(otherMissionId);

    const res = await getCards(boardActor());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      id: decision.id,
      companyId,
      status: "pending",
      interactionType: "single_select",
      sourceType: "mission_owner_human_input",
    });
    expect(res.body.data[0].sourceContext).toMatchObject({
      missionId,
      decisionKind: "choice",
      decisionPoint: "topic_selection",
    });
    expect(res.body.data[0].definition.options).toEqual([
      expect.objectContaining({ id: "topic-alpha", label: "주제 알파" }),
      expect.objectContaining({ id: "topic-beta", label: "주제 베타", recommended: true }),
    ]);
    expect(res.body.data[0].definition.actions[0]).toMatchObject({ outcome: "submit", requiresSelection: true });
  });

  it("excludes resolved cards from the pending read model", async () => {
    const { decision } = await emitCard();
    const actionId = decision.definition.actions[0]!.id;
    await operatorDecisionWriteService(db).resolve(decision.id, {
      actionId,
      selectedOptionIds: ["topic-alpha"],
      comment: null,
    }, "board-1");

    const res = await getCards(boardActor());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ data: [] });
  });

  it("enforces board and company access scope", async () => {
    expect((await getCards(boardActor([]))).status).toBe(403);
    expect((await getCards(agentActor())).status).toBe(403);
    expect((await getCards(boardActor())).status).toBe(200);
  });

  it("returns 404 for a missing mission", async () => {
    expect((await getCards(boardActor(), randomUUID())).status).toBe(404);
  });

  // [mission 정체성 2026-11-24] 라우터의 mission 조회는 PostgreSQL uuid 동등성으로 통과하고,
  //   카드 판독은 저장된 sourceContext.missionId 를 정규화 비교한다. 두 방향 모두 decision ID 로 확인한다.
  it("returns the stored upper-case mission card for a lower-case request", async () => {
    const { decision } = await emitCard(missionId.toUpperCase());

    const res = await getCards(boardActor(), missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(decision.id);
  });

  it("returns the stored lower-case mission card for an upper-case request", async () => {
    const { decision } = await emitCard();

    const res = await getCards(boardActor(), missionId.toUpperCase());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(decision.id);
  });

  // [mission 정체성 2026-11-24] PostgreSQL 은 하이픈 없는 uuid 표기도 같은 값으로 받는다.
  //   요청/저장 표기의 하이픈 유무가 달라도 같은 미션 카드로 읽혀야 한다.
  it("returns a hyphen-less stored mission card for a hyphenated request", async () => {
    const { decision } = await emitCard(missionId.replace(/-/g, ""));

    const res = await getCards(boardActor(), missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(decision.id);
  });

  it("returns a hyphenated stored mission card for a hyphen-less request", async () => {
    const { decision } = await emitCard();

    const res = await getCards(boardActor(), missionId.replace(/-/g, ""));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(decision.id);
  });

  it("excludes a non-choice mission decision stored for the same mission", async () => {
    const { decision } = await emitCard();
    // 같은 미션의 비-choice pending 사람 카드 — 대소문자가 달라 부분 유니크 인덱스를 통과한다.
    await db.insert(operatorDecisions).values({
      companyId,
      requestKey: `non-choice:${randomUUID()}`,
      requestHash: `non-choice:${randomUUID()}`,
      interactionType: "action",
      title: "Non-choice mission decision",
      sourceType: "mission_owner_human_input",
      sourceId: `non-choice:${randomUUID()}`,
      sourceContext: {
        missionId: missionId.toUpperCase(), workflowId: null, workflowRunId: null, artifactRefs: [],
        decisionKind: "escalate",
      },
      definition: nonChoiceDefinition,
      requestedByAgentId: ownerAgentId,
      requestedByUserId: null,
      continuationMode: "none",
    });

    const res = await getCards(boardActor(), missionId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.map((item: { id: string }) => item.id)).toEqual([decision.id]);
  });

  it("rejects a mission owned by another company under an authorized company path", async () => {
    const otherCompanyId = randomUUID();
    const otherCompanyAgentId = randomUUID();
    const otherCompanyMissionId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId, name: "OtherChoiceCo", issuePrefix: `D${otherCompanyId.slice(0, 4)}`,
    });
    await db.insert(agents).values({ id: otherCompanyAgentId, companyId: otherCompanyId, name: "OtherOwner" });
    await db.insert(missions).values({
      id: otherCompanyMissionId, companyId: otherCompanyId, ownerAgentId: otherCompanyAgentId,
      title: "Foreign mission", status: "active",
    });

    const res = await getCards(boardActor(), otherCompanyMissionId);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
  });
});
