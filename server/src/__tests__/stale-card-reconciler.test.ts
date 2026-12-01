// P0-12 사람 카드 수명 계약 회귀 시험. 카드/누적 상태는 실제 제출·emit 경로로 만들고,
// 시간·legacy 중복 상태만 최소한으로 조작한다. 모든 취소는 감사 reason 과 두 번째 스윕 멱등을 단정한다.
import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisionContinuations, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { reconcileStaleMissionHumanCards } from "../services/operator-decision-stale-card-reconciler.js";
import { sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip stale-card reconciler db tests: ${support.reason ?? "unsupported"}`);
const T0 = new Date("2026-11-20T00:00:00.000Z");
const choicePayload = (auto = false) => ({
  decisionKind: "choice", decisionPoint: "topic_selection", prompt: "주제를 선택해 주세요.",
  options: [{ id: "topic-alpha", label: "알파", summary: "알파 요약" }, { id: "topic-beta", label: "베타", summary: "베타 요약", recommended: true }],
  ...(auto ? { autoAdvanceProposal: { defaultOptionId: "topic-beta", safe: true, rationale: "되돌릴 수 있습니다." } } : {}),
});
const keyed = (requestKey: string, expectedCurrentLifetimeId: string | null = null, evidence = ""): MissionOwnerDecisionSubmit => ({
  decision: "request_input", reason: "사람 확인 필요", nextAction: "사람 확인", evidence,
  humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId },
});

describeDb("stale mission human card reconciler (embedded pg)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("stale-card-reconciler-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });

  async function world(runStatus = "failed") {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(), definitionId: randomUUID(),
      runId: randomUUID(), sourceId: randomUUID(), anchorId: randomUUID(), heartbeatId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "StaleCo", issuePrefix: `S${randomUUID().slice(0, 4)}` });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "Mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: w.definitionId, companyId: w.companyId, name: "wf" });
    await createWorkflowRunWithDefinition(db, { workflowId: w.definitionId, companyId: w.companyId, missionId: w.missionId,
      triggeredBy: "test", metadata: {} }, w.runId);
    await db.update(workflowRuns).set({ status: runStatus, createdAt: new Date("2026-11-19T00:00:00.000Z") }).where(eq(workflowRuns.id, w.runId));
    await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: w.runId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked", originRunId: w.runId },
      { id: w.anchorId, companyId: w.companyId, missionId: w.missionId, title: "Owner action", status: "in_progress",
        assigneeAgentId: w.agentId, originKind: "mission_main_executor_unblock", originId: w.sourceId },
    ]);
    await db.insert(heartbeatRuns).values({ id: w.heartbeatId, companyId: w.companyId, agentId: w.agentId,
      issueId: w.anchorId, status: "running" });
    await db.update(issues).set({ checkoutRunId: w.heartbeatId }).where(eq(issues.id, w.anchorId));
    return w;
  }
  type World = Awaited<ReturnType<typeof world>>;
  async function addFailedRun(w: World, runId: string) {
    await createWorkflowRunWithDefinition(db, { workflowId: w.definitionId, companyId: w.companyId, missionId: w.missionId, triggeredBy: "test", metadata: {} }, runId);
    await db.update(workflowRuns).set({ status: "failed", createdAt: new Date("2026-11-19T01:00:00.000Z") }).where(eq(workflowRuns.id, runId));
  }
  async function admissionSubmission(w: World, key: string, expectedLifetime: string | null = null,
    recoveryTarget?: MissionOwnerDecisionSubmit["recoveryTarget"]) {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.missionId, w.missionId))
      .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id)).limit(1);
    const [terminal] = await db.select().from(workflowTerminalDecisions).where(eq(workflowTerminalDecisions.workflowRunId, run!.id)).limit(1);
    return { ...keyed(key, expectedLifetime, JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record",
      attemptCount: 0, lastFailureCause: "terminal recovery exhausted", evidenceRef: { kind: "terminal_decision", id: terminal!.id } })),
      ...(recoveryTarget ? { recoveryTarget } : {}) };
  }
  async function submitCard(w: World, key: string, expectedLifetime: string | null = null,
    recoveryTarget?: MissionOwnerDecisionSubmit["recoveryTarget"]) {
    const submitted = await submitMissionOwnerDecision({ db, issueId: w.anchorId,
      actor: { actorType: "agent", actorId: w.agentId, agentId: w.agentId, runId: w.heartbeatId }, data: await admissionSubmission(w, key, expectedLifetime, recoveryTarget) });
    const card = await db.select().from(operatorDecisions).where(eq(operatorDecisions.sourceId, submitted.eventId)).then((rows) => rows[0]!);
    expect(card.status).toBe("pending");
    return { submitted, card };
  }
  const card = (id: string) => db.select().from(operatorDecisions).where(eq(operatorDecisions.id, id)).then((rows) => rows[0]!);
  const cancelAudits = async (id: string) => (await db.select().from(activityLog).where(eq(activityLog.entityId, id)))
    .filter((row) => row.action === "operator_decision.cancelled");
  const sweep = (input: { companyId?: string; missionId?: string; now?: Date; batchLimit?: number } = {}) =>
    reconcileStaleMissionHumanCards(db, input);
  async function expectRetained(id: string, input: Parameters<typeof sweep>[0] = {}) {
    expect(await sweep(input)).toMatchObject({ cancelled: 0 });
    expect((await card(id)).status).toBe("pending");
    expect(await sweep(input)).toMatchObject({ cancelled: 0 });
    expect(await cancelAudits(id)).toHaveLength(0);
  }
  async function expectCancelledOnce(id: string, reason: string, input: Parameters<typeof sweep>[0] = {}) {
    expect(await sweep(input)).toMatchObject({ cancelled: 1, cancelledIds: [id] });
    expect((await card(id)).status).toBe("cancelled");
    const audits = await cancelAudits(id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ operatorDecisionId: id, reason });
    expect(await sweep(input)).toMatchObject({ cancelled: 0 });
    expect(await cancelAudits(id)).toHaveLength(1);
  }
  async function answer(id: string) {
    await operatorDecisionWriteService(db).resolve(id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "테스트 응답" }, "board");
  }
  async function answerChoice(id: string) {
    await operatorDecisionWriteService(db).resolve(id,
      { actionId: "choose", selectedOptionIds: ["topic-beta"], comment: "테스트 선택" }, "board");
  }
  async function emitChoice(input: { companyId: string; missionId: string; agentId: string; issueId?: string | null; auto?: boolean }) {
    const emitted = await emitMissionOwnerChoiceCard(db, { companyId: input.companyId, missionId: input.missionId,
      issueId: input.issueId ?? null, actor: { type: "agent", id: input.agentId }, requestKey: `moc1:${randomUUID()}`, payload: choicePayload(input.auto) });
    return emitted.decision;
  }

  async function insertToolRecoveryEvidence(w: World) {
    const stepRunId = randomUUID();
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId: w.runId, stepId: "recover-tool", status: "failed" });
    await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId, issueId: w.anchorId,
      workflowRunId: w.runId, workflowStepRunId: stepRunId, eventType: "owner_tool_recovery_target_v1", layer: "mission_owner_recovery",
      idempotencyKey: `owner-tool-card:${stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId: w.runId, stepRunId } });
    return { kind: "tool_step" as const, workflowRunId: w.runId, stepRunId,
      expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: null };
  }

  it("a. latest run failed while the mission is active -> card stays", async () => {
    const w = await world("failed"); const { card: created } = await submitCard(w, "failed-run");
    expect((await db.select().from(workflowRuns).where(eq(workflowRuns.id, w.runId)))[0]!.status).toBe("failed");
    await expectRetained(created.id, { companyId: w.companyId, now: T0 });
  });

  it("b. admitted newer same-kind run -> old card cancelled once as run_replaced", async () => {
    const w = await world("failed"); const older = await submitCard(w, "older");
    await answer(older.card.id);
    const newerRunId = randomUUID();
    await addFailedRun(w, newerRunId);
    await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: newerRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    await db.update(issues).set({ originRunId: newerRunId }).where(eq(issues.id, w.sourceId));
    const newer = await submitCard(w, "newer", older.submitted.lifetimeId!);
    expect(newer.card.sourceContext).toMatchObject({ workflowRunId: newerRunId });
    await answer(newer.card.id);
    // legacy 배포 전 중복 상태 재현: 새 카드는 접수/응답됐고, 옛 카드만 pending 으로 남아 있다.
    await db.update(operatorDecisions).set({ createdAt: new Date("2026-11-19T02:00:00.000Z") }).where(eq(operatorDecisions.id, older.card.id));
    await db.update(operatorDecisions).set({ createdAt: new Date("2026-11-19T03:00:00.000Z") }).where(eq(operatorDecisions.id, newer.card.id));
    await db.update(operatorDecisions).set({ status: "pending", cancelledAt: null }).where(eq(operatorDecisions.id, older.card.id));
    await expectCancelledOnce(older.card.id, "run_replaced", { companyId: w.companyId, now: T0 });
    expect((await card(newer.card.id)).status).toBe("resolved");
  });

  it("c. terminal mission -> cancelled once with audit", async () => {
    const w = await world(); const { card: created } = await submitCard(w, "terminal");
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, w.missionId));
    await expectCancelledOnce(created.id, "mission_terminal", { companyId: w.companyId, now: T0 });
  });

  it("d. anchor closes before TTL -> card stays and a human answer is accepted", async () => {
    const w = await world(); const { card: created } = await submitCard(w, "anchor-closed");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.anchorId));
    await expectRetained(created.id, { companyId: w.companyId, now: T0 });
    await answer(created.id);
    expect((await card(created.id)).status).toBe("resolved");
    expect(await sweep({ companyId: w.companyId, now: T0 })).toMatchObject({ cancelled: 0 });
  });

  it("e. TTL elapsed plus done anchor -> expires; nothing is granted or retried", async () => {
    const w = await world(); const choice = await emitChoice({ companyId: w.companyId, missionId: w.missionId, agentId: w.agentId, issueId: w.anchorId, auto: true });
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, w.anchorId));
    const future = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const heartbeatCount = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, w.companyId));
    await expectCancelledOnce(choice.id, "ttl_expired", { companyId: w.companyId, now: future });
    expect(await db.select().from(operatorDecisionContinuations).where(eq(operatorDecisionContinuations.operatorDecisionId, choice.id))).toHaveLength(0);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, w.companyId))).toHaveLength(heartbeatCount.length);
    const actions = (await db.select().from(activityLog).where(eq(activityLog.entityId, choice.id))).map((row) => row.action);
    expect(actions).not.toContain("mission.owner.human_input_auto_resolved");
    expect((await card(choice.id)).result).toBeNull();
  });

  it("f. replacement rejected at admission while the admitted card is pending -> old card stays", async () => {
    const w = await world("failed"); const older = await submitCard(w, "old-live");
    const newerRunId = randomUUID();
    await addFailedRun(w, newerRunId);
    await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: newerRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    // 접수된 카드가 아직 pending 이면 지연된 교체 요청은 materialization 이전의 상입 거부로
    // 차단된다 — 카드 생성/회수 없이 기존 pending 카드가 유일한 표면으로 남는다. 답변된
    // 카드에 대한 내구 순서 거부(superseded_workflow_run)는 시험 i 가 단정한다.
    await expect(submitMissionOwnerDecision({ db, issueId: w.anchorId,
      actor: { actorType: "agent", actorId: w.agentId, agentId: w.agentId, runId: w.heartbeatId },
      data: await admissionSubmission(w, "rejected", older.submitted.lifetimeId!) })).rejects.toMatchObject({ status: 422,
      details: expect.objectContaining({ code: "mission_owner_human_input_card_pending" }) });
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(1);
    await expectRetained(older.card.id, { companyId: w.companyId, now: T0 });
  });

  it("g. missing anchor -> retained before TTL, then expires on TTL", async () => {
    const w = await world();
    const choice = await emitChoice({ companyId: w.companyId, missionId: w.missionId, agentId: w.agentId, issueId: null });
    await expectRetained(choice.id, { companyId: w.companyId, now: new Date() });
    const future = new Date(Date.now() + 3 * 60 * 60 * 1000);
    await expectCancelledOnce(choice.id, "ttl_expired", { companyId: w.companyId, now: future });
  });

  it("h. retireable pending candidate behind 50 retained pending cards is retired in one call", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "BulkCo", issuePrefix: `B${randomUUID().slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
    // 50장은 anchor 가 살아 있어 TTL 이 지나도 유지되는 카드다 — 자격 프리필터가 후보 선택에서
    // 걸러내지 못하면 첫 페이지(50)를 모두 소비해 뒤의 회수 대상이 굶는다. 모두 같은 시각에
    // backdate 하되, 회수 대상은 가장 나중 시각으로 두어 keyset 순서상 50장 뒤에 놓이게 한다.
    for (let index = 0; index < 50; index += 1) {
      const missionId = randomUUID(), issueId = randomUUID();
      await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: `Bulk ${index}`, status: "active" });
      await db.insert(issues).values({ id: issueId, companyId, missionId, title: `Anchor ${index}`, status: "in_progress", assigneeAgentId: agentId });
      const retained = await emitChoice({ companyId, missionId, agentId, issueId });
      await db.update(operatorDecisions).set({ createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) })
        .where(eq(operatorDecisions.id, retained.id));
    }
    const retireMissionId = randomUUID();
    await db.insert(missions).values({ id: retireMissionId, companyId, ownerAgentId: agentId, title: "Retire me", status: "active" });
    const retireable = await emitChoice({ companyId, missionId: retireMissionId, agentId, issueId: null });
    await db.update(operatorDecisions).set({ createdAt: new Date(Date.now() - 150 * 60 * 1000) })
      .where(eq(operatorDecisions.id, retireable.id));
    const first = await sweep({ companyId, now: new Date(), batchLimit: 50 });
    expect(first).toMatchObject({ cancelled: 1, cancelledIds: [retireable.id] });
    expect(first.cancellations).toEqual([{ id: retireable.id, reason: "ttl_expired" }]);
    expect((await card(retireable.id)).status).toBe("cancelled");
    const second = await sweep({ companyId, now: new Date(), batchLimit: 50 });
    expect(second).toMatchObject({ cancelled: 0 });
    const remaining = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
    expect(remaining).toHaveLength(51);
    expect(remaining.filter((row) => row.status === "pending")).toHaveLength(50);
  });

  it("i. newer same-kind card answered then newer run fails -> delayed older-run request is rejected", async () => {
    const w = await world("failed");
    const newerRunId = randomUUID();
    await addFailedRun(w, newerRunId);
    await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: newerRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    await db.update(issues).set({ originRunId: newerRunId }).where(eq(issues.id, w.sourceId));
    const newer = await submitCard(w, "newer-answered");
    await answer(newer.card.id);
    await db.update(workflowRuns).set({ status: "failed" }).where(eq(workflowRuns.id, newerRunId));
    await db.update(issues).set({ originRunId: w.runId }).where(eq(issues.id, w.sourceId));
    await expect(submitMissionOwnerDecision({ db, issueId: w.anchorId,
      actor: { actorType: "agent", actorId: w.agentId, agentId: w.agentId, runId: w.heartbeatId },
      data: await admissionSubmission(w, "delayed-older", newer.submitted.lifetimeId!) })).rejects.toMatchObject({ status: 422,
      details: expect.objectContaining({ code: "superseded_workflow_run" }) });
    expect((await card(newer.card.id)).status).toBe("resolved");
    expect(await cancelAudits(newer.card.id)).toHaveLength(0);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toHaveLength(1);
  });

  it("j. replacement beyond the first 50 nonmatching admitted cards is retired in the same sweep", async () => {
    const w = await world("failed");
    const older = await submitCard(w, "paginated-old");
    await answer(older.card.id);
    for (let index = 0; index < 51; index += 1) {
      const noise = await emitChoice({ companyId: w.companyId, missionId: w.missionId, agentId: w.agentId, issueId: w.anchorId });
      await answerChoice(noise.id);
    }
    const newerRunId = randomUUID();
    await addFailedRun(w, newerRunId);
    await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId: newerRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test" });
    await db.update(issues).set({ originRunId: newerRunId }).where(eq(issues.id, w.sourceId));
    const newer = await submitCard(w, "paginated-new", older.submitted.lifetimeId!);
    await answer(newer.card.id);
    await db.update(operatorDecisions).set({ status: "pending", cancelledAt: null }).where(eq(operatorDecisions.id, older.card.id));
    await expectCancelledOnce(older.card.id, "run_replaced", { companyId: w.companyId, now: T0, batchLimit: 50 });
    expect((await card(newer.card.id)).status).toBe("resolved");
  });

  it("k. fresh tool-recovery card on latest failed run survives both sweeps until answered", async () => {
    const w = await world("failed");
    const recoveryTarget = await insertToolRecoveryEvidence(w);
    const created = await submitCard(w, "fresh-tool-recovery", null, recoveryTarget);
    await db.update(issues).set({ status: "done", updatedAt: new Date(Date.now() - 120_000) }).where(eq(issues.id, w.anchorId));
    const now = new Date();
    await expect(sweep({ companyId: w.companyId, now })).resolves.toMatchObject({ cancelled: 0 });
    await expect(sweepTerminalAnchorDeadCards(db, now)).resolves.toMatchObject({ cancelled: 0 });
    expect((await card(created.card.id)).status).toBe("pending");
    await answer(created.card.id);
    expect((await card(created.card.id)).status).toBe("resolved");
    await expect(sweepTerminalAnchorDeadCards(db, now)).resolves.toMatchObject({ cancelled: 0 });
  });

});
