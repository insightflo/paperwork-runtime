import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, operatorDecisions } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";

/**
 * [S5-1c] 자가운영 진단 봇용 순수 읽기 전용 목록 계약.
 *
 * card-summaries 모듈만 목 처리한다(human-operator-request-summary-display.test.ts 패턴).
 * drizzle·@paperwork/db 는 실물을 쓴다 — read.list 등 라우트의 실제 데이터 읽기 그대로 두고
 * ensureSummary 호출 횟수만 스파이로 검증한다. Vitest 는 card-summaries.ts 의
 * BACKGROUND_ENABLED 를 꺼서 DB 행 수가 아니라 호출 계약을 재야 한다.
 *
 * 검증 범위:
 * - 읽기 전용 라우트는 회사 내 agent 도 통과시키고(401/403 위계 유지) 요청자 밖 카드도 포함해
 *   회사 전체 pending 카드를 반환한다.
 * - 라우트 계층 쓰기 0: ensureSummary 를 절대 부르지 않는다(board 전용 목록은 양성 대조군으로
 *   1회 호출). 기존 board 전용 목록의 agent 거부(403)와 변경 계약(resolve·cancel)의 agent
 *   거부(403)는 그대로 유지된다.
 */

const mockCardSummaryService = vi.hoisted(() => ({
  getRow: vi.fn(),
  getRows: vi.fn(),
  ensureSummary: vi.fn(),
  retranslate: vi.fn(),
}));
vi.mock("../services/card-summaries.js", () => ({ cardSummaryService: () => mockCardSummaryService }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const definition = {
  options: [],
  actions: [
    { id: "hold", label: "Hold", outcome: "hold", tone: "neutral", requiresSelection: false },
    { id: "reject", label: "Reject", outcome: "reject", tone: "danger", requiresSelection: false },
  ],
  selection: null,
  comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
  approvedScope: [],
  forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Hold or reject this work?",
    evidence: [{ label: "Decision request", href: "/operator-decisions/fixture", location: "Decision fixture > request" }],
    interpretation: "The operator is choosing whether this fixture work should remain stopped.",
    impact: { ifApproved: "The selected action is recorded.", ifRejected: "The alternate action is recorded.", ifWrong: "The wrong work state could be retained." },
    unresolvedFacts: [],
    questions: ["Does the requested action match the linked work?"],
    recommendedNextStep: "Review the request and choose one action.",
    requiredReviewer: "Human Operator",
  },
};

describeDb("operator decision bot read-only list (S5-1c)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let otherCompanyId: string;
  let botAgentId: string;
  let peerAgentId: string;
  let crossCompanyAgentId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("operator-decision-bot-readonly-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    // pending 카드에 캐시된 해석 행이 없는 상태(빈 맵) — ensureSummary 유무 계약만 본다.
    mockCardSummaryService.getRows.mockResolvedValue(new Map());
    mockCardSummaryService.ensureSummary.mockResolvedValue(null);
    await db.delete(operatorDecisions);
    await db.delete(agents);
    await db.delete(companies);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "BotCo", issuePrefix: `B${companyId.slice(0, 4)}` });
    otherCompanyId = randomUUID();
    await db.insert(companies).values({ id: otherCompanyId, name: "OtherCo", issuePrefix: `O${otherCompanyId.slice(0, 4)}` });
    botAgentId = randomUUID();
    await db.insert(agents).values({ id: botAgentId, companyId, name: "Diagnostics bot" });
    peerAgentId = randomUUID();
    await db.insert(agents).values({ id: peerAgentId, companyId, name: "Peer agent" });
    crossCompanyAgentId = randomUUID();
    await db.insert(agents).values({ id: crossCompanyAgentId, companyId: otherCompanyId, name: "Cross-company agent" });
  });

  function appFor(actor: Record<string, unknown>) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      (req as any).actor = actor;
      next();
    });
    server.use("/api", operatorDecisionRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const boardActor = () => ({
    type: "board", userId: "board-user", companyIds: [], source: "local_implicit", isInstanceAdmin: true,
  });
  const botActor = () => ({ type: "agent", agentId: botAgentId, companyId, runId: null });
  const peerActor = () => ({ type: "agent", agentId: peerAgentId, companyId, runId: null });
  const crossActor = () => ({ type: "agent", agentId: crossCompanyAgentId, companyId: otherCompanyId, runId: null });

  async function insertCard(
    requestKey: string,
    requester: { agentId: string | null; userId: string | null },
  ) {
    const [card] = await db.insert(operatorDecisions).values({
      companyId,
      requestKey,
      requestHash: requestKey,
      interactionType: "action",
      title: "Bot readonly fixture",
      description: "",
      sourceType: "system",
      sourceId: "fixture",
      definition,
      issueId: null,
      requestedByAgentId: requester.agentId,
      requestedByUserId: requester.userId,
      continuationMode: "none",
    }).returning();
    return card;
  }

  it("rejects unauthenticated read-only requests with 401", async () => {
    const res = await request(appFor({ type: "none" }))
      .get(`/api/companies/${companyId}/operator-decisions/read-only`);
    expect(res.status, JSON.stringify(res.body)).toBe(401);
  });

  it("lets a board user call the read-only list", async () => {
    const card = await insertCard("board-read", { agentId: null, userId: "board-user" });
    const res = await request(appFor(boardActor()))
      .get(`/api/companies/${companyId}/operator-decisions/read-only`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(card.id);
    expect(res.body.data[0].humanSummary).toBeNull();
  });

  it("returns company rows to a same-company agent including non-requester cards", async () => {
    const boardCard = await insertCard("bot-list-board", { agentId: null, userId: "board-user" });
    const peerCard = await insertCard("bot-list-peer", { agentId: peerAgentId, userId: null });
    const res = await request(appFor(botActor()))
      .get(`/api/companies/${companyId}/operator-decisions/read-only`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.data.map((d: { id: string }) => d.id);
    // 진단 봇(botAgentId)은 두 카드 어느쪽의 요청자도 아니다 — 전부 요청자 밖 카드다.
    expect(ids).toContain(boardCard.id);
    expect(ids).toContain(peerCard.id);
    expect(res.body.data).toHaveLength(2);
  });

  it("rejects a cross-company agent with 403", async () => {
    const res = await request(appFor(crossActor()))
      .get(`/api/companies/${companyId}/operator-decisions/read-only`);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
  });

  it("keeps the existing board-only list rejecting agent actors with 403", async () => {
    const res = await request(appFor(botActor()))
      .get(`/api/companies/${companyId}/operator-decisions`);
    expect(res.status, JSON.stringify(res.body)).toBe(403);
  });

  it("never calls ensureSummary on the read-only list while the board-only list does (positive control)", async () => {
    const card = await insertCard("bot-spy", { agentId: null, userId: "board-user" });
    const readOnly = await request(appFor(botActor()))
      .get(`/api/companies/${companyId}/operator-decisions/read-only`);
    expect(readOnly.status, JSON.stringify(readOnly.body)).toBe(200);
    expect(readOnly.body.data).toHaveLength(1);
    expect(mockCardSummaryService.ensureSummary).toHaveBeenCalledTimes(0);

    const boardList = await request(appFor(boardActor()))
      .get(`/api/companies/${companyId}/operator-decisions`);
    expect(boardList.status, JSON.stringify(boardList.body)).toBe(200);
    expect(mockCardSummaryService.ensureSummary).toHaveBeenCalledTimes(1);
    const [argCompanyId, cardKind, cardId, view] = mockCardSummaryService.ensureSummary.mock.calls[0];
    expect([argCompanyId, cardKind, cardId]).toEqual([companyId, "operator_decision", card.id]);
    expect(view).toMatchObject({ kind: "operator_decision", title: "Bot readonly fixture" });
  });

  it("keeps agent actors forbidden from resolving decisions", async () => {
    const card = await insertCard("bot-resolve-403", { agentId: null, userId: "board-user" });
    const res = await request(appFor(botActor()))
      .post(`/api/operator-decisions/${card.id}/resolve`)
      .send({ actionId: "hold", selectedOptionIds: [], comment: null });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
  });

  it("keeps non-requester agents forbidden from cancelling (board-created and peer cards)", async () => {
    const boardCard = await insertCard("bot-cancel-board", { agentId: null, userId: "board-user" });
    const botCard = await insertCard("bot-cancel-own", { agentId: botAgentId, userId: null });
    // 봇이 보드 생성 카드를 취소 → 403.
    const onBoardCard = await request(appFor(botActor()))
      .post(`/api/operator-decisions/${boardCard.id}/cancel`).send({});
    expect(onBoardCard.status, JSON.stringify(onBoardCard.body)).toBe(403);
    expect(onBoardCard.body).toMatchObject({ error: "Only the requester can cancel this decision" });
    // 요청자 밖 동일 회사 에이전트가 봇 생성 카드를 취소 → 403.
    const onBotCard = await request(appFor(peerActor()))
      .post(`/api/operator-decisions/${botCard.id}/cancel`).send({});
    expect(onBotCard.status, JSON.stringify(onBotCard.body)).toBe(403);
    expect(onBotCard.body).toMatchObject({ error: "Only the requester can cancel this decision" });
  });
});
