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
});
