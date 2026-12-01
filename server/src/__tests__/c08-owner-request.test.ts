// C08 adopted plan:37–118,215: exact current-key replay, explicit CAS replacement,
// legacy compatibility and post-commit recovery. Fixtures contain only initial authority facts.
// Closure below uses the accepted state writer; it does not claim stage-14 native integration.
import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { closeOwnerHumanRequest } from "../services/missions/owner-human-request-state.js";
import { renewOwnerHumanRequestWithCard } from "../services/missions/owner-human-request-renew.js";
import { ownerHumanLifetimeSchema } from "../services/missions/owner-human-request-contract.js";
import { publishLiveEvent } from "../services/live-events.js";
import { createMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
// [루트 트랜잭션 카드 실패 주입] 카드 생성은 이제 제출 루트 트랜잭션 안에서 일어난다 — 실패 주입은
//   실제 구현을 유지하는 vi.fn 래퍼로 카드 생성 자체를 거부한다(옛 post-commit 이중 트랜잭션 경계는 폐기).
vi.mock("../services/missions/mission-owner-human-input-card.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/missions/mission-owner-human-input-card.js")>();
  return { ...actual, createMissionOwnerHumanInputDecisionCard: vi.fn(actual.createMissionOwnerHumanInputDecisionCard) };
});
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; agentId: string; issueId: string; sourceId: string; runId: string; oldRunId: string; workflowRunId: string; evidence: string };
const keyed = (requestKey: string, expectedCurrentLifetimeId: string | null = null, reason = "A"): MissionOwnerDecisionSubmit => ({
  decision: "request_input", reason, nextAction: "사람 확인", evidence: "원천 근거", humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId } });

describeDb("C08 actual owner human submission", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db, other: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("c08-owner-request-");
    db = createDb(database.connectionString); other = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await other?.$client.end({ timeout: 5 }); await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  async function world(oversight = false): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), sourceId: randomUUID(), runId: randomUUID(),
      oldRunId: randomUUID(), workflowRunId: randomUUID(), evidence: "" };
    await db.insert(companies).values({ id: w.companyId, name: "C08 request", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "C08 request", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action", status: "in_progress", assigneeAgentId: w.agentId,
        originKind: oversight ? "mission_main_executor_oversight" : "mission_main_executor_unblock", originId: oversight ? null : w.sourceId },
    ]);
    await db.insert(heartbeatRuns).values([w.oldRunId, w.runId].map((id) => ({ id, companyId: w.companyId,
      agentId: w.agentId, issueId: w.issueId, status: id === w.runId ? "running" : "succeeded" })));
    await db.update(issues).set({ checkoutRunId: w.oldRunId }).where(eq(issues.id, w.issueId));
    const [definition] = await db.insert(workflowDefinitions).values({ companyId: w.companyId, name: "admission evidence" }).returning();
    await createWorkflowRunWithDefinition(db, { workflowId: definition!.id, companyId: w.companyId, missionId: w.missionId, triggeredBy: "test", metadata: {} }, w.workflowRunId);
    await db.update(workflowRuns).set({ status: "failed", createdAt: new Date(Date.now() - 600_000) }).where(eq(workflowRuns.id, w.workflowRunId));
    const [terminal] = await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: w.workflowRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" }).returning({ id: workflowTerminalDecisions.id });
    w.evidence = JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 0, lastFailureCause: "terminal diagnosis records exhausted bounded recovery",
      evidenceRef: { kind: "terminal_decision", id: terminal!.id } });
    return w;
  }
  const actor = (w: World) => ({ actorType: "agent" as const, actorId: w.agentId, agentId: w.agentId, runId: w.runId }); const submit = (w: World, data = keyed("A"), connection = db) => {
    const evidence = typeof data.evidence === "string" && data.evidence !== "원천 근거" ? data.evidence : w.evidence;
    return submitMissionOwnerDecision({ db: connection, issueId: w.issueId, actor: actor(w), data: { ...data, evidence } }); };
  const seedFailedRun = async (w: World, workflowId: string, workflowRunId: string) => {
    await createWorkflowRunWithDefinition(db, { workflowId, companyId: w.companyId, missionId: w.missionId, triggeredBy: "test", metadata: {} }, workflowRunId);
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, workflowRunId)); };
  const terminalEvidence = async (w: World, workflowRunId: string) => {
    const [row] = await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" }).returning({ id: workflowTerminalDecisions.id });
    return JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 0, lastFailureCause: "terminal diagnosis records exhausted bounded recovery",
      evidenceRef: { kind: "terminal_decision", id: row!.id } });
  };
  const retryEvidence = (workflowRunId: string, stepRunId: string) => JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "retry_exhausted",
    attemptCount: 2, lastFailureCause: "bounded retries remained blocked", attempts: [{ action: "retry", outcome: "failed", cause: "bounded retry remained blocked" },
      { action: "retry", outcome: "failed", cause: "bounded retry remained blocked" }], target: { workflowRunId, stepRunId, executionGeneration: 0 } });
  function app(w: World) {
    const server = express(); server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId: w.runId }; next(); });
    server.use("/api", workflowAgentApiRoutes(db)); server.use(errorHandler); return server;
  }
  const events = (w: World) => db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, w.companyId)).orderBy(workflowTransitionEvents.id);
  const cards = (w: World) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId)).orderBy(operatorDecisions.id);
  const lifetimes = async (w: World) => (await events(w)).filter((row) => row.eventType === "owner_human_lifetime_v1")
    .map((row) => ownerHumanLifetimeSchema.parse(row.payload));
  const alerts = (w: World) => vi.mocked(publishLiveEvent).mock.calls.filter(([event]) => event.companyId === w.companyId && event.type === "mission.human_input_requested");
  const snapshot = (w: World) => Promise.all([events(w), cards(w),
    db.select().from(issues).where(eq(issues.companyId, w.companyId)).orderBy(issues.id),
    db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId)).orderBy(activityLog.id)]);
  async function unchanged(w: World, operation: () => Promise<unknown>, status = 409) {
    const before = await snapshot(w), emissions = alerts(w).length;
    await expect(operation()).rejects.toMatchObject({ status });
    expect(await snapshot(w)).toEqual(before); expect(alerts(w)).toHaveLength(emissions);
  }
  // [R2 2026-11-08] 미션당 열린 사람 카드 1장 계약 — 교체/재요청은 현재 카드에 사람이
  // 답한 뒤에만 가능하다. 테스트는 카드를 답하는 것으로 다음 라운드를 연다.
  async function answerPendingCard(w: World) {
    const [pending] = (await cards(w)).filter((row) => row.status === "pending");
    if (!pending) return;
    await operatorDecisionWriteService(db).resolve(pending.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "테스트 응답" }, "board");
  }

  it("actual HTTP preserves a public-valid 12000-byte key and replays one event/lifetime/moi2 card", async () => {
    const w = await world(), key = randomBytes(9000).toString("base64"), body = { ...keyed(key), evidence: "" };
    body.evidence = w.evidence;
    const first = await request(app(w)).post(`/api/issues/${w.issueId}/owner-recovery/decision`).send(body);
    const again = await request(app(w)).post(`/api/issues/${w.issueId}/owner-recovery/decision`).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201); expect(again.status).toBe(201);
    expect(again.body.eventId).toBe(first.body.eventId);
    const saved = await lifetimes(w); expect(saved).toHaveLength(1);
    expect(saved[0]!.requestKey).toBe(key); expect(saved[0]!.decisionEventId).toBe(first.body.eventId);
    expect(await cards(w)).toHaveLength(1);
    expect((await cards(w))[0]).toMatchObject({ requestKey: `moi2:${saved[0]!.lifetimeId}`, sourceId: first.body.eventId });
    expect(alerts(w)).toHaveLength(1);
    expect((await events(w)).filter((row) => row.eventType === "owner_human_card_v1")).toHaveLength(1);
  });

  it("the real decision writer replays an explicit key and rejects a different body without a second event", async () => {
    const w = await world(), humanRequest = keyed("writer").humanRequest!;
    const write = (reason = "A") => db.transaction((tx) => recordMissionOwnerDecision({ db: tx,
      issue: { id: w.issueId, companyId: w.companyId, missionId: w.missionId },
      submission: { decision: "request_input", reason }, humanRequest,
      sourceIssueId: w.sourceId, heartbeatRunId: w.runId }));
    const first = await write(); expect(await write()).toEqual(first);
    await unchanged(w, () => write("B")); expect(await events(w)).toHaveLength(1);
  });

  it("A→B→A requires new keys and distinct originals; old keys, changed bodies and stale CAS leave state untouched", async () => {
    const w = await world(), a = await submit(w, keyed("A1"));
    // [R2 2026-11-08] 카드가 답변 대기 중인 동안의 교체 요청은 422 로 거부된다.
    await expect(submit(w, keyed("B", a.lifetimeId!, "B"))).rejects.toMatchObject({ status: 422,
      details: expect.objectContaining({ code: "mission_owner_human_input_card_pending" }) });
    await answerPendingCard(w);
    const b = await submit(w, keyed("B", a.lifetimeId!, "B"));
    expect(await submit(w, keyed("B", a.lifetimeId!, "B"))).toEqual(b);
    await answerPendingCard(w); // CAS 거부 계약 검증은 카드가 답답한 상태에서(과거 상태 그대로).
    // [P0-12 내구 순서 2026-11-30 6de64703] 소비된 과거 키(A1)의 재전송은 원장 멱등으로 옛 이벤트를
    //   가리키고, 그 이벤트보다 새로 접수된 같은-kind 카드(B)가 존재한다 — stale-key 409 이전에
    //   superseded_workflow_run 422 로 fail-closed 한다(상태 불변 계약은 동일).
    const beforeSuperseded = await snapshot(w), emissionsSuperseded = alerts(w).length;
    await expect(submit(w, keyed("A1", b.lifetimeId!))).rejects.toMatchObject({ status: 422,
      details: expect.objectContaining({ code: "superseded_workflow_run" }) });
    expect(await snapshot(w)).toEqual(beforeSuperseded); expect(alerts(w)).toHaveLength(emissionsSuperseded);
    await unchanged(w, () => submit(w, keyed("B", b.lifetimeId!, "different")));
    await unchanged(w, () => submit(w, keyed("B", null, "B")));
    await unchanged(w, () => submit(w, keyed("C", a.lifetimeId!)));
    const a2 = await submit(w, keyed("A2", b.lifetimeId!));
    expect(new Set([a.eventId, b.eventId, a2.eventId]).size).toBe(3);
    expect(new Set([a.lifetimeId, b.lifetimeId, a2.lifetimeId]).size).toBe(3);
    expect(await lifetimes(w)).toHaveLength(3); expect(await cards(w)).toHaveLength(3);
    expect(alerts(w)).toHaveLength(3);
  });

  it("two real connections serialize replacements so only one same-CAS candidate wins", async () => {
    const w = await world(), a = await submit(w);
    await answerPendingCard(w); // [R2] 카드 대기 중 교체 차단 — 답한 뒤 경합한다.
    const results = await Promise.allSettled([submit(w, keyed("left", a.lifetimeId!, "L")),
      submit(w, keyed("right", a.lifetimeId!, "R"), other)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await lifetimes(w)).toHaveLength(2); expect(await cards(w)).toHaveLength(2);
    expect(alerts(w)).toHaveLength(2);
  });

  it("an explicit current key survives a new authenticated heartbeat and real stale-checkout adoption", async () => {
    const w = await world(), first = await submit(w);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, w.runId));
    const next = { ...w, runId: randomUUID() };
    await db.insert(heartbeatRuns).values({ id: next.runId, companyId: w.companyId,
      agentId: w.agentId, issueId: w.issueId, status: "running" });
    expect(await submit(next)).toEqual(first);
    expect((await db.select().from(issues).where(eq(issues.id, w.issueId)))[0]!.checkoutRunId).toBe(next.runId);
    expect((await lifetimes(w))[0]!.heartbeatRunId).toBe(w.runId);
    expect(await cards(w)).toHaveLength(1); expect(alerts(w)).toHaveLength(1);
  });

  it("preserves legacy first/repeat merge and moi1 one-card semantics; structured current replay stays exact", async () => {
    const w = await world(), a = await submit(w, { decision: "request_input", reason: "A" });
    expect(await submit(w, { decision: "request_input", reason: "A" })).toEqual(a);
    expect((await cards(w))[0]!.requestKey).toBe(`moi1:${a.eventId}`);
    // [P0-12/13 one-card merge 2026-12-01 3337c835] 같은 run/anchor 의 legacy 무키 반복은 내용이
    //   달라도 현재 lifetime 에 채택된다 — 새 판단 이벤트는 원장에 남지만 lifetime·카드는 하나로
    //   유지된다(교체 없음). 따라서 과거 내용 재전송은 더 이상 identityRequired 회귀가 아니라
    //   채택된 현재 lifetime 의 멱등 replay 다. cross-run 모호성 거부는 아래 별도 테스트가 커버한다.
    const b = await submit(w, { decision: "request_input", reason: "B" });
    expect(b.eventId).not.toBe(a.eventId);
    expect(b.lifetimeId).toBe(a.lifetimeId);
    expect(b.operatorDecisionId).toBe(a.operatorDecisionId);
    expect(await lifetimes(w)).toHaveLength(1);
    expect(await cards(w)).toHaveLength(1);
    // 과거 내용(A)의 재전송 — 대체가 일어난 적 없으므로 현재 lifetime 의 정확한 replay 로 수용된다.
    expect(await submit(w, { decision: "request_input", reason: "A" })).toEqual(a);
    // 구조화 현재 재제출 — 원본 내용 그대로 봉인 키를 명시하면 같은 응답으로 멱등 replay 된다.
    expect(await submit(w, { decision: "request_input", reason: "A", humanRequest: a.humanRequest })).toEqual(a);
    // 봉인 키를 다른 내용으로 쓰면 key-conflict 409 — 상태는 불변이다.
    await unchanged(w, () => submit(w, { decision: "request_input", reason: "B", humanRequest: b.humanRequest }));
    expect(await lifetimes(w)).toHaveLength(1);
    expect(await cards(w)).toHaveLength(1);
    // 사람 알림은 접수된 새 판단 이벤트(A, 채택된 B)마다 1회씩 — replay/충돌 재전송은 추가 발행하지 않는다.
    expect(alerts(w)).toHaveLength(2);
  });

  it("ambiguous cross-run legacy input rolls back checkout adoption and returns the current structured request", async () => {
    const w = await world(), first = await submit(w, { decision: "request_input", reason: "A" });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, w.runId));
    const next = { ...w, runId: randomUUID() };
    await db.insert(heartbeatRuns).values({ id: next.runId, companyId: w.companyId,
      agentId: w.agentId, issueId: w.issueId, status: "running" });
    await unchanged(w, () => submit(next, { decision: "request_input", reason: "A" }));
    expect(await submit(next, { ...first.submission, humanRequest: first.humanRequest })).toEqual(first);
  });

  it.each(["owner", "heartbeat", "source", "checkout", "mission", "board"])(
    "preserves %s denial with no checkout, request, card or notification write", async (damage) => {
      const w = await world(), foreign = await world();
      if (damage === "owner") await db.update(missions).set({ ownerAgentId: foreign.agentId }).where(eq(missions.id, w.missionId));
      if (damage === "heartbeat") await db.update(heartbeatRuns).set({ issueId: w.sourceId }).where(eq(heartbeatRuns.id, w.runId));
      if (damage === "source") await db.update(issues).set({ originId: foreign.sourceId }).where(eq(issues.id, w.issueId));
      if (damage === "checkout") await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, w.oldRunId));
      if (damage === "mission") await db.update(missions).set({ status: "cancelled" }).where(eq(missions.id, w.missionId));
      const operation = damage === "board" ? () => submitMissionOwnerDecision({ db, issueId: w.issueId,
        actor: { actorType: "user", actorId: "board", agentId: null, runId: null }, data: keyed("A") }) : () => submit(w);
      await unchanged(w, operation, ["owner", "board"].includes(damage) ? 403 : 409);
    });

  it("rolls back actual checkout/original/lifetime/pointer/alert writes when the submission transaction fails", async () => {
    const w = await world(), transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce((callback) => transaction(async (tx) => {
      await callback(tx); throw new Error("submission interrupted after writes");
    }));
    try { await unchanged(w, () => submit(w).catch((error) => { throw Object.assign(error, { status: 500 }); }), 500); }
    finally { spy.mockRestore(); }
    expect(await events(w)).toHaveLength(0); expect(await cards(w)).toHaveLength(0);
  });

  it("rolls back the whole submission when the in-transaction card write fails and recovers on fresh resubmission", async () => {
    // [루트 트랜잭션 계약 2026-11-30 c2d3b3b9 + shaped 500 2026-12-01 58373b52] 카드 생성은 제출
    //   루트 트랜잭션 안에서 일어난다 — 실패하면 checkout/원장/lifetime/포인터/알림이 전부 함께
    //   롤백된다(옛 post-commit 경계: 커밋된 요청만 남기고 카드만 실패하는 모델은 폐기). 유지되는
    //   불변식은 카드 없는 커밋된 요청이 운영자에게 보이지 않는다는 것이고, 복구는 같은 lifetime
    //   수리가 아니라 완전히 새로운 접수다.
    const w = await world();
    vi.mocked(createMissionOwnerHumanInputDecisionCard).mockRejectedValueOnce(new Error("card transaction interrupted"));
    await expect(submit(w)).rejects.toMatchObject({ status: 500, details: { code: "mission_owner_human_input_card_failed" } });
    expect(await events(w)).toHaveLength(0); expect(await cards(w)).toHaveLength(0);
    expect(alerts(w)).toHaveLength(0);
    const recovered = await submit(w); expect(await lifetimes(w)).toHaveLength(1);
    expect((await cards(w))[0]!.requestKey).toBe(`moi2:${recovered.lifetimeId}`);
    expect(alerts(w)).toHaveLength(1);
    expect(await submit(w)).toEqual(recovered); expect(alerts(w)).toHaveLength(1);
  });

  it("recurrence after accepted state closure requires a new key and retains exact original-CAS replay", async () => {
    const w = await world(), first = await submit(w);
    await db.transaction(async (tx) => {
      const auth = await lockOwnerHumanRequestAuthority(tx, { companyId: w.companyId, missionId: w.missionId,
        ownerActionIssueId: w.issueId, agentId: w.agentId, heartbeatRunId: w.runId, purpose: "settle" });
      await tx.update(issues).set({ status: "done" }).where(eq(issues.id, w.sourceId));
      await closeOwnerHumanRequest(auth, first.lifetimeId!);
    });
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, w.sourceId));
    await unchanged(w, () => submit(w, keyed("A", first.lifetimeId!)));
    const body = keyed("recurrence", first.lifetimeId!), second = await submit(w, body);
    expect(second.eventId).not.toBe(first.eventId); expect(second.lifetimeId).not.toBe(first.lifetimeId);
    expect(await submit(w, body)).toEqual(second); expect(await lifetimes(w)).toHaveLength(2);
  });

  it("uses a verified tool-card run/step while preserving optional human targets and nonhuman tool restrictions", async () => {
    const w = await world(), workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "tool", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, workflowRunId);
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "tool", status: "failed", retryCount: 2, metadata: { toolResult: { success: false, failure: { schemaVersion: 1, code: "timeout", retryability: "transient" } } } });
    await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId,
      issueId: w.issueId, workflowRunId, workflowStepRunId: stepRunId, layer: "mission_owner_recovery",
      eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:${stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId, stepRunId } });
    const target = { kind: "tool_step" as const, workflowRunId, stepRunId, expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: null };
    await submit(w, { ...keyed("A"), recoveryTarget: target, evidence: retryEvidence(workflowRunId, stepRunId) }); expect((await lifetimes(w))[0]!.scope.target).toEqual({ kind: "tool_step", workflowRunId, stepRunId });
    await unchanged(w, () => submit(w, { decision: "retry_source_issue" }));
    await unchanged(w, () => submit(w, { ...keyed("bad"), recoveryTarget: { ...target, expectedAuthorityVersion: 1 } }), 422);
  });

  it("preserves oversight scope/target prohibition and nonhuman return/schema/reassignment contracts", async () => {
    const w = await world(true), workflowId = randomUUID(), workflowRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "oversight", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, workflowRunId);
    await submit(w, { ...keyed("oversight"), sourceIssueRef: "not authority", evidence: await terminalEvidence(w, workflowRunId) });
    expect((await lifetimes(w))[0]!.scope.target).toEqual({ kind: "oversight" });
    expect((await lifetimes(w))[0]!.sourceIssueId).toBeNull();
    await unchanged(w, () => submit(w, { ...keyed("bad"), recoveryTarget: { kind: "issue", issueId: w.sourceId } }));
    const plain = await world(), result = await submit(plain, { decision: "no_action_waiting" });
    expect(result).not.toHaveProperty("lifetimeId"); expect(await lifetimes(plain)).toHaveLength(0); expect(await cards(plain)).toHaveLength(0);
    const rejected = await request(app(plain)).post(`/api/issues/${plain.issueId}/owner-recovery/decision`).send({ decision: "reassign_source_issue", nextAction: plain.agentId });
    expect(rejected.status).toBe(400);
  });

  // [Stage 4 2026-11-17] oversight 는 미션 단위 신원이다 — auth.run 은 읽기 시점 최신 실패 run으로
  // 다시 선정되므로, R1 제출 후 재시작 run R2 가 실패하면 run 불일치로 GET current 가 409 가 되고
  // 문서화된 CAS 교체 루프(expectedCurrentLifetimeId 확보 → replaced) 자체가 막힌다.
  it("oversight current read survives a newer failed run and unblocks the CAS replacement loop", async () => {
    const w = await world(true), workflowId = randomUUID(), r1 = randomUUID(), r2 = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "oversight", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, r1); await db.update(workflowRuns).set({ createdAt: new Date(Date.now() - 60_000) }).where(eq(workflowRuns.id, r1));
    const first = await submit(w, { ...keyed("oversight-r1"), evidence: await terminalEvidence(w, r1) });
    expect((await lifetimes(w))[0]!.cardInput.workflowRunId).toBe(r1);
    await answerPendingCard(w);
    const settled = await request(app(w)).get(`/api/issues/${w.issueId}/owner-recovery/decision/current`);
    expect(settled.status).toBe(200); expect(settled.body.closure).toBeNull();
    expect(settled.body.card.status).toBe("resolved");
    await seedFailedRun(w, workflowId, r2);
    const current = await request(app(w)).get(`/api/issues/${w.issueId}/owner-recovery/decision/current`);
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.lifetimeId).toBe(first.lifetimeId);
    expect(current.body.closure).toBeNull(); expect(current.body.card.status).toBe("resolved");
    expect(current.body.resubmit.humanRequest.expectedCurrentLifetimeId).toBe(first.lifetimeId);
    const second = await request(app(w)).post(`/api/issues/${w.issueId}/owner-recovery/decision`)
      .send({ ...keyed("oversight-r2", first.lifetimeId!), evidence: await terminalEvidence(w, r2) });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.lifetimeId).not.toBe(first.lifetimeId);
    const savedCards = await cards(w);
    expect(savedCards).toHaveLength(2);
    const pendingCard = savedCards.find((row) => row.status === "pending");
    expect(pendingCard!.requestKey).toBe(`moi2:${second.body.lifetimeId}`);
    const end = (await events(w)).find((row) => row.eventType === "owner_human_end_v1");
    expect(end!.payload).toMatchObject({ kind: "owner_human_end_v1",
      lifetimeId: first.lifetimeId, reason: "replaced", nextLifetimeId: second.body.lifetimeId });
  });

  // source_issue 스코프는 run 참조가 곧 카드 사실이므로 run 이동 시 여전히 fail-closed(409) 여야 한다.
  it("source scope current read still fails closed when the source run reference moves", async () => {
    const w = await world(), workflowId = randomUUID(), r1 = randomUUID(), r2 = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "source", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, r1);
    await db.update(issues).set({ originRunId: r1 }).where(eq(issues.id, w.sourceId));
    await submit(w, { ...keyed("source-r1"), evidence: await terminalEvidence(w, r1) });
    expect((await lifetimes(w))[0]!.cardInput.workflowRunId).toBe(r1);
    await answerPendingCard(w);
    await seedFailedRun(w, workflowId, r2);
    await db.update(issues).set({ originRunId: r2 }).where(eq(issues.id, w.sourceId));
    const current = await request(app(w)).get(`/api/issues/${w.issueId}/owner-recovery/decision/current`);
    expect(current.status).toBe(409);
  });

  // [terminal renew 2026-11-17] 다중 홉 갱신 수명(A1→A2→A3)의 현재 카드는 종결된 현재 앵커(A3)
  //   위에서도 사람이 답할 수 있어야 한다. resolve 경로만 뿌리 수명까지 올라가 settle 잠금으로
  //   검증하므로, 종결 앵커가 거부되거나 뿌리 이외의 수명으로 잠겨도 409 가 된다.
  it("resolves a multi-hop renewed tool-step card on its terminal anchor after the step generation moved", async () => {
    const w = await world(), workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
    const a2 = randomUUID(), a3 = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "tool", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, workflowRunId);
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "tool", status: "failed", retryCount: 2, metadata: { toolResult: { success: false, failure: { schemaVersion: 1, code: "timeout", retryability: "transient" } } } });
    const toolLink = (issueId: string, version: 1 | 2) => ({ companyId: w.companyId, missionId: w.missionId,
      issueId, workflowRunId, workflowStepRunId: stepRunId, layer: "mission_owner_recovery",
      eventType: "owner_tool_recovery_target_v1",
      idempotencyKey: version === 1 ? `owner-tool-card:${stepRunId}` : `owner-tool-card:v2:${stepRunId}:${issueId}`,
      payload: version === 1
        ? { schemaVersion: 1, kind: "tool_step", workflowRunId, stepRunId }
        : { schemaVersion: 2, kind: "tool_step", companyId: w.companyId, missionId: w.missionId,
          anchorIssueId: issueId, sourceIssueId: w.sourceId, workflowRunId, stepRunId } });
    await db.insert(workflowTransitionEvents).values(toolLink(w.issueId, 1));
    await db.insert(issues).values([
      { id: a2, companyId: w.companyId, missionId: w.missionId, title: "Owner action A2",
        status: "todo", assigneeAgentId: w.agentId,
        originKind: "mission_main_executor_unblock", originId: w.sourceId },
      { id: a3, companyId: w.companyId, missionId: w.missionId, title: "Owner action A3",
        status: "todo", assigneeAgentId: w.agentId,
        originKind: "mission_main_executor_unblock", originId: w.sourceId },
    ]);
    await db.insert(workflowTransitionEvents).values([toolLink(a2, 2), toolLink(a3, 2)]);
    const first = await submit(w, { ...keyed("tool-root"), evidence: retryEvidence(workflowRunId, stepRunId),
      recoveryTarget: { kind: "tool_step", workflowRunId, stepRunId,
        expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: null } });
    const renewTo = (previousLifetimeId: string, anchorIssueId: string) => db.transaction((tx) =>
      renewOwnerHumanRequestWithCard(tx, { companyId: w.companyId, previousLifetimeId,
        anchorIssueId, requestKey: `owner-tool-renewal:v2:${stepRunId}:${anchorIssueId}` }));
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.issueId));
    const second = await renewTo(first.lifetimeId!, a2);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, a2));
    const third = await renewTo(second.current.lifetime.lifetimeId, a3);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, a3));
    await db.update(workflowStepRuns).set({ executionGeneration: 1 }).where(eq(workflowStepRuns.id, stepRunId));
    const resolved = await operatorDecisionWriteService(db).resolve(third.card.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: null }, "board");
    expect(resolved.decision.status).toBe("resolved");
  });

  // [admit gate 2026-11-17] tool_step·oversight 원천은 소스의 종결(자동 회수형) 런을 카드 억제
  //   근거로 쓰지 않는다 — 그 런은 이 제출의 복구 대상이 아니다(tool-recovery-card.ts 경계와 동일).
  it("admits a tool-step submission whose oversight source has a settled auto-recoverable run", async () => {
    const w = await world(), oversightId = randomUUID(), workflowId = randomUUID(),
      workflowRunId = randomUUID(), stepRunId = randomUUID();
    await db.insert(issues).values({ id: oversightId, companyId: w.companyId, missionId: w.missionId,
      title: "Oversight", status: "todo", assigneeAgentId: w.agentId,
      originKind: "mission_main_executor_oversight" });
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId: w.companyId,
      agentId: w.agentId, issueId: oversightId, status: "cancelled",
      errorCode: "issue_status_blocked", settledAt: new Date() });
    await db.update(issues).set({ originId: oversightId }).where(eq(issues.id, w.issueId));
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "tool", stepsJson: [{ id: "tool", type: "tool", toolNames: ["tool"], onFailure: "retry", maxRetries: 2 }] });
    await seedFailedRun(w, workflowId, workflowRunId);
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "tool", status: "failed", retryCount: 2, metadata: { toolResult: { success: false, failure: { schemaVersion: 1, code: "timeout", retryability: "transient" } } } });
    await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId,
      issueId: w.issueId, workflowRunId, workflowStepRunId: stepRunId, layer: "mission_owner_recovery",
      eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:${stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId, stepRunId } });
    const result = await submit(w, { ...keyed("tool-oversight"), evidence: retryEvidence(workflowRunId, stepRunId),
      recoveryTarget: { kind: "tool_step", workflowRunId, stepRunId,
        expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: null } });
    expect(result.lifetimeId).toBeTruthy();
    const pending = (await cards(w)).find((card) => card.status === "pending");
    expect(pending?.requestKey).toBe(`moi2:${result.lifetimeId}`);
  });
});
