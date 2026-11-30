// server/src/__tests__/mission-owner-human-input-e2e.integration.test.ts
//
// [목적] 사람 핸드오프 결정 전 구간 계약 E2E(계획 2026-10-17-human-decision-escalation-contract
//   Stage 3): 미션 오너 request_input/escalate 제출(POST /issues/:id/owner-recovery/decision) →
//   operator decision 카드 생성(requestKey=moi1:{eventId}) → 운영자 resolve → requester(오너)
//   웨이크 전달까지를 라우트 레벨로 증명한다. Stage 1 브리지(mission-owner-human-input-card)와
//   Stage 2 UI 바인딩 규약(행 evidenceRefs.decisionEventId ↔ 카드 requestKey)의 접합을 함께 검증한다.
// [시나리오] S1 풀 루프 / S2 중복 제출 멱등+알림 1회 / S3 카드 생성 실패 fail-closed(D4) /
//   S4 열린 상태 churn 은 resolve 허용 + 종결 앵커 409 후 복원 재해결(D5 앵커 issueId+issueStatus, 종결 기준) / S5 escalate 동일 계약 /
//   S6 C4 인박스↔카드 연결 키가 라우트 응답에서 유지됨.
// [웨이크 모드] durable worker가 발급 키·수신자를 확정한다. 종료 run 전달을 여기서, active bounded deferral은 C08 admission에서 검증한다.
// [주의] 서버 로직 변경은 이 테스트가 실제 결함을 잡았을 때만 한다. 인접 계약(dedup·알림 1회·
//   oversight 제한·agent_required·기존 카드 경로)은 수정하지 않는다.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agentRuntimeState,
  agentTaskSessions,
  agentWikiEntries,
  agentWakeupRequests,
  agents,
  companies,
  companySecrets,
  companySkills,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  missionSessions,
  operatorDecisionContinuations,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowTerminalDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import { errorHandler } from "../middleware/index.js";
import { operatorDecisionRoutes } from "../routes/operator-decisions.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { publishLiveEvent } from "../services/live-events.js";
import { listCompanyHumanOperatorRequests } from "../services/missions/human-operator-requests.js";
import { heartbeatService } from "../services/heartbeat.js";
import { operatorDecisionContinuationWorker } from "../services/operator-decision-continuation-worker.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import {
  buildMissionOwnerHumanInputDecisionCard,
  createMissionOwnerHumanInputDecisionCard,
  MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED,
  MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
  type MissionOwnerHumanInputCardSpec,
} from "../services/missions/mission-owner-human-input-card.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
// [S3] D4 post-commit 실패 경로 주입용 — 결정적 빌더는 실제 구현을 유지한다(Stage 1 테스트와 동일 패턴).
vi.mock("../services/missions/mission-owner-human-input-card.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/missions/mission-owner-human-input-card.js")>();
  return { ...actual, createMissionOwnerHumanInputDecisionCard: vi.fn(actual.createMissionOwnerHumanInputDecisionCard) };
});

function publishesOfType(type: string) {
  return vi.mocked(publishLiveEvent).mock.calls.filter((call) => (call[0] as { type?: string })?.type === type);
}

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("mission owner human-input decision card contract E2E", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let ownerId: string;
  let missionId: string;
  let issueId: string;
  let runId: string;
  let terminalDecisionId: string;
  let seededWorkflowRunId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mission-owner-human-input-e2e-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  beforeEach(async () => {
    companyId = randomUUID();
    ownerId = randomUUID();
    missionId = randomUUID();
    issueId = randomUUID();
    runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "HumanInputE2E", issuePrefix: `E2${companyId.slice(0, 4)}`, requireBoardApprovalForNewAgents: false });
    // 어댑터 지정 없음(기본 process) — resolve 웨이크 실행 체인이 테스트 안에서 종료 상태까지
    //   도달해야 afterEach 정리와 경합하지 않는다(operator-decision-routes 시드와 동일).
    await db.insert(agents).values({ id: ownerId, companyId, name: "mission-owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: ownerId, title: "E2E mission", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Owner oversight", status: "in_progress", originKind: "mission_main_executor_oversight", assigneeAgentId: ownerId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: ownerId, issueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, issueId));
    // P0-14 admission hardening: human-card submissions require structured evidence backed by
    // an unconsumed terminal diagnosis for the mission's latest failed run.
    const [definition] = await db.insert(workflowDefinitions).values({ companyId, name: "E2E flow" }).returning();
    const workflowRunId = randomUUID();
    seededWorkflowRunId = workflowRunId;
    await insertFrozenWorkflowRun(db, { id: workflowRunId, workflowId: definition!.id, companyId, missionId, status: "failed" });
    const [terminal] = await db.insert(workflowTerminalDecisions).values({ companyId, workflowRunId,
      decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "test", origin: "test" }).returning({ id: workflowTerminalDecisions.id });
    terminalDecisionId = terminal!.id;
  });

  afterEach(async () => {
    await waitForHeartbeatExecutionsToDrain(db);
    vi.clearAllMocks();
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(operatorDecisionContinuations);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agentTaskSessions);
    await db.delete(agentWikiEntries);
    await db.delete(missionSessions);
    await db.delete(companySecrets);
    await db.delete(companySkills);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(operatorDecisions);
    await db.delete(workflowTerminalDecisions);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  }, 15_000);

  function app(actor: "board" | "owner" = "board") {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor === "board"
        ? { type: "board", userId: "board-user", companyIds: [], source: "local_implicit", isInstanceAdmin: true }
        : { type: "agent", agentId: ownerId, companyId, runId };
      next();
    });
    server.use("/api", workflowAgentApiRoutes(db));
    server.use("/api", operatorDecisionRoutes(db));
    server.use(errorHandler);
    return server;
  }

  const decisionBody = (overrides: Record<string, unknown> = {}) => ({
    decision: "request_input",
    reason: "권한 밖 결정이라 사람 승인이 필요합니다",
    nextAction: "운영자 승인 후 다음 단계를 진행해 주세요",
    evidence: JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record",
      attemptCount: 0, lastFailureCause: "terminal recovery exhausted",
      evidenceRef: { kind: "terminal_decision", id: terminalDecisionId } }),
    ...overrides,
  });
  const submitDecision = (body: Record<string, unknown> = decisionBody()) =>
    request(app("owner")).post(`/api/issues/${issueId}/owner-recovery/decision`).send(body);
  const resolveCard = (cardId: string, body: Record<string, unknown> = { actionId: "approve", selectedOptionIds: ["approve"], comment: "승인합니다 — 진행하세요" }) =>
    request(app("board")).post(`/api/operator-decisions/${cardId}/resolve`).send(body);

  async function pendingCards() {
    const res = await request(app("board")).get(`/api/companies/${companyId}/operator-decisions`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as Array<{ id: string; requestKey: string; sourceId: string; status: string; sourceType: string; issueId: string | null; requestedBy: { type: string; id: string } | null }>;
  }
  async function moiCard(eventId: string) {
    const card = (await pendingCards()).find((row) => row.requestKey === `moi1:${eventId}`);
    expect(card, `pending card moi1:${eventId} missing`).toBeTruthy();
    return card!;
  }
  async function historyCard(eventId: string) {
    const res = await request(app("board")).get(`/api/companies/${companyId}/operator-decisions?view=history`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const card = (res.body.data as Array<{ id: string; requestKey: string; status: string; resolvedByUserId: string | null }>)
      .find((row) => row.requestKey === `moi1:${eventId}`);
    expect(card, `history card moi1:${eventId} missing`).toBeTruthy();
    return card!;
  }
  async function completeOwnerRun() {
    // run 종료 후 resolve → 즉시 웨이크가 새 queued 행으로 전달되는 표준 모드를 만든다.
    // 'succeeded' + 기본 finalization_version=0(settled_at NULL)은 in-flight 절
    // (queued/running + terminal-unsettled v1) 어느 쪽에도 걸리지 않아 플래그와 무관하게
    // 섹션 [B] mission-run dedup(queued 강제)을 피한다.
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
  }
  async function deliverContinuation(cardId: string) {
    expect(await operatorDecisionContinuationWorker(db, { wakeup: heartbeatService(db).wakeup,
      workerId: `human-input-e2e:${cardId}` }).pollOnce(new Date())).toBe(1);
    const [continuation] = await db.select().from(operatorDecisionContinuations)
      .where(eq(operatorDecisionContinuations.operatorDecisionId, cardId));
    return db.select({
      agentId: agentWakeupRequests.agentId,
      reason: agentWakeupRequests.reason,
      status: agentWakeupRequests.status,
    }).from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, continuation!.idempotencyKey!));
  }

  it("S1: owner request_input submission creates the card, operator resolve wakes the mission owner", async () => {
    // 1) 오너 제출 — 라우트 201 + ledger eventId
    const submitted = await submitDecision();
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body).toMatchObject({ decision: "request_input", eventId: expect.any(String) });
    const eventId: string = submitted.body.eventId;

    // 2) 카드 생성 확인 — GET 목록에서 requestKey=moi1:{eventId}
    const card = await moiCard(eventId);
    expect(card).toMatchObject({
      sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE,
      sourceId: eventId,
      status: "pending",
      issueId,
      requestedBy: { type: "agent", id: ownerId },
    });
    const detail = await request(app("board")).get(`/api/operator-decisions/${card.id}`);
    expect(detail.status).toBe(200);
    const definition = detail.body.data.definition;
    expect(definition.options.map((option: { id: string }) => option.id)).toEqual(["restart-workflow-from-start", "approve", "hold", "reject"]);
    // [표시 완화 2026-11-13 #726] 재시작 후보(moi) 카드는 저장 계약 '사유 필수'가 "." 자리채움을
    //   강요해 GET 표시 사본에서만 optional 로 완화한다 — 저장 행의 원본 계약은 불변이라는 게 불변식.
    //   카드가 workflowRunId 를 고정하면서 재시작 옵션이 붙어(b686f594 fixture) 이 완화 대상이 된다.
    expect(definition.comment.mode).toBe("optional");
    const [storedCardRow] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id));
    expect((storedCardRow!.definition as { comment?: { mode?: string } }).comment?.mode).toBe("required");
    expect(definition.humanReview.evidence[0]).toMatchObject({ href: `/issues/${issueId}` });

    // 3) run 종료 후 운영자 resolve → 200 applied
    await completeOwnerRun();
    const resolved = await resolveCard(card.id);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.data).toMatchObject({
      applied: true,
      decision: { status: "resolved", resolvedByUserId: "board-user", result: { actionId: "approve", outcome: "approve", selectedOptionIds: ["approve"] } },
    });

    // 4) C3 — requester(미션 오너)에게 멱등 웨이크 전달
    const wakes = await deliverContinuation(card.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: ownerId, reason: "operator_decision_resolved" });

    // 5) delivery bridge — owner-action 이슈에 결정 코멘트
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, issueId));
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain(card.id);
  }, 30_000);

  it("S2: identical resubmission dedups to the same eventId, reuses the card, and alerts once", async () => {
    const first = await submitDecision();
    expect(first.status).toBe(201);
    const second = await submitDecision();
    expect(second.status).toBe(201);
    expect(second.body.eventId).toBe(first.body.eventId);

    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.requestKey).toBe(`moi1:${first.body.eventId}`);
    expect(cards[0]!.sourceId).toBe(first.body.eventId);

    // 알림 1회 계약 — 사람 알림(mission.human_input_requested)도, 카드 생성 이벤트도 1회.
    expect(publishesOfType("mission.human_input_requested")).toHaveLength(1);
    expect(publishesOfType("operator_decision.created")).toHaveLength(1);
    const inboxActivities = await db.select().from(activityLog)
      .where(eq(activityLog.entityId, issueId));
    expect(inboxActivities.filter((row) => row.action === "mission.owner.human_input_requested")).toHaveLength(1);
  });

  it("S3: card-write failure fails the submission closed atomically (no partial state) and recovers by fresh resubmission", async () => {
    // 매핑 실패 실제 모드 — 빌더는 앵커/옵션을 해석할 수 없으면 422(mapping_failed)로 fail-closed 한다.
    const spec: MissionOwnerHumanInputCardSpec = {
      companyId, missionId, decisionEventId: randomUUID(), decision: "request_input",
      ownerActionIssueId: issueId, ownerActionIssueStatus: "in_progress",
      requestedByAgentId: ownerId,
    };
    try {
      buildMissionOwnerHumanInputDecisionCard({ ...spec, structuredOptions: [{ id: "", label: "x" }] });
      expect.unreachable("mapping failure expected");
    } catch (error) {
      expect(error).toMatchObject({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } });
    }

    // [루트 트랜잭션 계약 2026-11-30 c2d3b3b9 + shaped 500 2026-12-01 58373b52] 카드 생성은 제출
    //   루트 트랜잭션 안에서 일어난다 — 실패하면 ledger 결정·lifetime·알림 materialization 이 전부
    //   함께 롤백된다(옛 D4 post-commit 경계는 폐기). shaped 500 details 는 code + decisionEventId
    //   (롤백된 이벤트의 진단용 id)만 담는다 — 커밋된 requestKey 가 존재하지 않으므로 재제출 안내
    //   키도 없다. 유지되는 불변식: 카드 없는 커밋된 요청이 운영자에게 보이지 않는다(fail-closed).
    vi.mocked(createMissionOwnerHumanInputDecisionCard).mockRejectedValueOnce(new Error("injected card write failure"));
    const failed = await submitDecision();
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(failed.body).toMatchObject({
      details: {
        code: "mission_owner_human_input_card_failed",
        decisionEventId: expect.any(String),
      },
    });
    expect(failed.body.details).not.toHaveProperty("requestKey");
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId))).toHaveLength(0);

    // 원자 롤백 — ledger 결정 행과 사람 알림 발행이 모두 남지 않는다.
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.issueId, issueId))).toHaveLength(0);
    expect(publishesOfType("mission.human_input_requested")).toHaveLength(0);

    // 재제출 — 롤백됐으므로 dedup 대상이 없는 완전히 새로운 접수: 새 eventId 로 카드 1장과 알림 1회.
    const replay = await submitDecision();
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.eventId).toEqual(expect.any(String));
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.requestKey).toBe(`moi1:${replay.body.eventId}`);
    expect(publishesOfType("mission.human_input_requested")).toHaveLength(1);
  });

  it("S4: open-state issue churn keeps the moi card resolvable; a terminal anchor no longer blocks resolution", async () => {
    const submitted = await submitDecision();
    const eventId: string = submitted.body.eventId;
    const card = await moiCard(eventId);
    // D5 앵커 확인 — 스냅샷은 owner-action 이슈의 issueId+issueStatus 와 호출부가 실제 행 존재를
    //   검증한 workflowRunId 를 담는다(oversight 권위는 미션의 최신 실패 run 을 고정 — 시드한 실패 run).
    const [row] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, card.id));
    expect((row!.sourceContext as { targetSnapshot: Record<string, unknown> }).targetSnapshot)
      .toEqual({ issueId, issueStatus: "in_progress", workflowRunId: seededWorkflowRunId });

    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
    await completeOwnerRun();
    const resolved = await resolveCard(card.id);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.data).toMatchObject({ applied: true, decision: { status: "resolved" } });
    const wakes = await deliverContinuation(card.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: ownerId, reason: "operator_decision_resolved" });

    // 종결 앵커는 여전히 409 target_changed — 두 번째 결정 이벤트(실제 브리지 서비스로 직접 생성)로
    //   증명한다. 첫 resolve 의 웨이크 체인이 오너 run 을 새로 떠워려 checkout 이 이동했으므로 라우트
    //   재제출 대신 동일 생산자(createMissionOwnerHumanInputDecisionCard)를 쓴다(제출 라우트는 S1–S3 커버).
    const secondEventId = randomUUID();
    await createMissionOwnerHumanInputDecisionCard(db, {
      companyId, missionId, decisionEventId: secondEventId, decision: "request_input",
      ownerActionIssueId: issueId, ownerActionIssueStatus: "in_progress",
      requestedByAgentId: ownerId, reason: "종결 앵커 409 경로 증명용 두 번째 요청",
    });
    const [secondRow] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, `moi1:${secondEventId}`));
    expect(secondRow).toMatchObject({ status: "pending" });
    const secondCardId: string = secondRow!.id;
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
    // [2026-11-08 개정] 종결 앵커도 사람 resolve 를 막지 않는다(mission_alive 정책) — 오너 회수
    // run 이 앵커를 닫아도 사람이 답할 수 있어야 한다(2026-11-07 남발: 앵커 종결 → 409 +
    // sweep 취소 → 5분마다 재발행 루프).
    const resolvedOnTerminal = await resolveCard(secondCardId);
    expect(resolvedOnTerminal.status, JSON.stringify(resolvedOnTerminal.body)).toBe(200);
    expect(resolvedOnTerminal.body.data).toMatchObject({ applied: true, decision: { status: "resolved" } });
    const [resolvedRow] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, secondCardId));
    expect(resolvedRow).toMatchObject({ status: "resolved" });
    // 이미 확정된 결정의 멱드 재요청은 그대로 두다(거부 아님).
    const replayed = await resolveCard(secondCardId);
    expect(replayed.status, JSON.stringify(replayed.body)).toBe(200);
    expect(replayed.body.data).toMatchObject({ decision: { status: "resolved" } });
  }, 30_000);

  it("S5: escalate submissions satisfy the same card contract and deliver the resolve wake", async () => {
    const submitted = await submitDecision({ ...decisionBody(), decision: "escalate", reason: "외부 의존성 장애라 내 권한으로 돌파할 수 없습니다" });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    expect(submitted.body).toMatchObject({ decision: "escalate", eventId: expect.any(String) });
    const eventId: string = submitted.body.eventId;

    const card = await moiCard(eventId);
    expect(card).toMatchObject({ sourceType: MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE, sourceId: eventId, issueId, requestedBy: { type: "agent", id: ownerId } });
    const detail = await request(app("board")).get(`/api/operator-decisions/${card.id}`);
    expect(detail.body.data.definition.humanReview.decisionSubject).toContain("escalate");

    // 이 E2E는 종료 run 표준 전달을 검증한다. active bounded deferral은 C08 admission이 소유한다.
    await completeOwnerRun();
    const resolved = await resolveCard(card.id);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.data).toMatchObject({ applied: true, decision: { status: "resolved" } });
    const wakes = await deliverContinuation(card.id);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ agentId: ownerId, reason: "operator_decision_resolved" });
  }, 30_000);

  it("S6: the inbox row and the card keep the C4 join key (decisionEventId ↔ requestKey) on route responses", async () => {
    const submitted = await submitDecision();
    const eventId: string = submitted.body.eventId;

    // 인박스 행(UI requests 섹션)의 decisionEventId 참조
    const requests = await listCompanyHumanOperatorRequests(db, { companyId });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ issueId, missionId });
    expect(requests[0]!.event.evidenceRefs[0]).toMatchObject({ type: "log", ref: eventId });

    // 카드 쪽 — Stage 2 UI 바인딩 규약(requestKey=moi1:{eventId})이 라우트 GET 응답에 그대로 노출된다.
    const pendingBefore = await moiCard(eventId);
    expect(pendingBefore).toMatchObject({ sourceId: eventId, status: "pending", issueId });

    await completeOwnerRun();
    const resolved = await resolveCard(pendingBefore.id);
    expect(resolved.status).toBe(200);

    // 해결 후 양쪽 상태 일치 — pending 목록에서 사라지고 history 에 resolved 로 남는다(같은 requestKey).
    expect((await pendingCards()).some((row) => row.requestKey === `moi1:${eventId}`)).toBe(false);
    const after = await historyCard(eventId);
    expect(after).toMatchObject({ status: "resolved", resolvedByUserId: "board-user" });
    expect(after.requestKey).toBe(`moi1:${eventId}`);
  }, 30_000);
});
