// C08 adopted plan:38–118,216. Expectations come from the public current-request contract:
// GET never writes; POST keeps 201/audit/guards; current identity never falls back to old history.
// Successful requests/cards/continuations below are produced by their actual existing writers.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperclipai/shared";
import { activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns,
  issueComments, issues, missions, operatorDecisions, operatorDecisionContinuations,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { readOwnerHumanRequest } from "../services/missions/owner-human-request-read.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { publishLiveEvent } from "../services/live-events.js";
import { appendOrRefreshMissionOwnerHumanInputInstructions, buildMainExecutorOversightDescription,
  HUMAN_INPUT_INSTRUCTIONS_START_MARKER as START, HUMAN_INPUT_INSTRUCTIONS_END_MARKER as END,
  MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS } from "../services/missions/oversight-human-input-instructions.js";
import { buildMissionOwnerUnblockDescription } from "../services/missions/mission-owner-unblock-description.js";
import { buildToolStepRecoveryDescription } from "../services/missions/tool-step-recovery-description.js";
import { loadToolRecoveryBriefFacts } from "../services/missions/tool-recovery-brief-facts.js";
import { createMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
// Card-write failure injection for the fail-closed atomic submission test — the pass-through
// spy keeps the real implementation for every other test (same pattern as the E2E S3 suite).
vi.mock("../services/missions/mission-owner-human-input-card.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/missions/mission-owner-human-input-card.js")>();
  return { ...actual, createMissionOwnerHumanInputDecisionCard: vi.fn(actual.createMissionOwnerHumanInputDecisionCard) };
});
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; agentId: string; sourceId: string;
  issueId: string; runId: string; oldRunId: string; terminalDecisionId?: string };
const keyed = (requestKey = "A", expectedCurrentLifetimeId: string | null = null,
  reason = "原文 A"): MissionOwnerDecisionSubmit => ({ decision: "request_input", reason,
  nextAction: "사람 확인", evidence: "원천 근거",
  humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId } });

it("C08 refreshes complete instruction markers and preserves incomplete descriptions", () => {
  const fresh = appendOrRefreshMissionOwnerHumanInputInstructions(`prefix\n${START}\nold\n${END}\nsuffix`);
  expect(fresh).toBe(`prefix\n${START}\n${MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS}\n${END}\nsuffix`);
  expect(appendOrRefreshMissionOwnerHumanInputInstructions(fresh)).toBe(fresh);
  expect(appendOrRefreshMissionOwnerHumanInputInstructions("")).toContain(MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS);
  for (const broken of [`prefix${START}old`, `old${END}suffix`])
    expect(appendOrRefreshMissionOwnerHumanInputInstructions(broken)).toBe(broken);
});

describeDb("C08 actual current-request HTTP routes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>, db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("c08-owner-routes-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  async function world(oversight = false): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(),
      sourceId: randomUUID(), issueId: randomUUID(), runId: randomUUID(), oldRunId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "C08 routes", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId,
      ownerAgentId: w.agentId, title: "C08 routes", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action",
        status: "in_progress", assigneeAgentId: w.agentId,
        originKind: oversight ? "mission_main_executor_oversight" : "mission_main_executor_unblock",
        originId: oversight ? null : w.sourceId },
    ]);
    await db.insert(heartbeatRuns).values([w.oldRunId, w.runId].map((id) => ({ id,
      companyId: w.companyId, agentId: w.agentId, issueId: w.issueId,
      status: id === w.runId ? "running" : "succeeded" })));
    await db.update(issues).set({ checkoutRunId: w.oldRunId }).where(eq(issues.id, w.issueId));
    return w;
  }
  function app(w: World, liaison = false) {
    const server = express(); server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId: w.runId,
        isHermesOpsLiaison: liaison, hermesOpsMode: "advisor" }; next();
    });
    server.use("/api", workflowAgentApiRoutes(db)); server.use(errorHandler); return server;
  }
  const url = (w: World) => `/api/issues/${w.issueId}/owner-recovery/decision`;
  // P0-14: human-card submissions whose mission has a latest workflow run need structured
  // schemaVersion 1 evidence backed by an unconsumed terminal diagnosis of the latest failed
  // run; oversight issues have no legacy exemption. admitTerminalFailure seeds that durable
  // chain (creating the failed run unless the world already owns one) and post() attaches it.
  async function admitTerminalFailure(w: World, existingWorkflowRunId?: string) {
    let workflowRunId = existingWorkflowRunId;
    if (!workflowRunId) {
      const [definition] = await db.insert(workflowDefinitions).values({ companyId: w.companyId, name: "evidence flow" }).returning();
      workflowRunId = randomUUID();
      await insertFrozenWorkflowRun(db, { id: workflowRunId, workflowId: definition!.id, companyId: w.companyId,
        missionId: w.missionId, status: "failed" });
    }
    const [terminal] = await db.insert(workflowTerminalDecisions).values({ companyId: w.companyId, workflowRunId,
      decidedAuthorityVersion: 0, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "test", origin: "test" }).returning({ id: workflowTerminalDecisions.id });
    w.terminalDecisionId = terminal!.id;
  }
  const evidenceOf = (w: World) => JSON.stringify({ schemaVersion: 1, exhausted: true,
    cause: "mission_recovery_record", attemptCount: 0, lastFailureCause: "terminal recovery exhausted",
    evidenceRef: { kind: "terminal_decision", id: w.terminalDecisionId } });
  const post = async (w: World, data = keyed()) => {
    if (!w.terminalDecisionId) await admitTerminalFailure(w);
    return request(app(w)).post(url(w)).send({ ...data, evidence: evidenceOf(w) });
  };
  // [R2 2026-11-08] 미션당 열린 사람 카드 1장 계약 — 교체(replacement)는 현재 카드에 사람이
  // 답한 뒤에만 가능하다. 테스트는 카드를 답하는 것으로 다음 라운드를 연다.
  async function answerPendingCard(w: World) {
    const [pending] = (await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId)))
      .filter((row) => row.status === "pending");
    if (!pending) return;
    await operatorDecisionWriteService(db).resolve(pending.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "테스트 응답" }, "board");
  }
  const events = (w: World) => db.select().from(workflowTransitionEvents)
    .where(eq(workflowTransitionEvents.companyId, w.companyId)).orderBy(workflowTransitionEvents.id);
  const snapshot = (w: World) => Promise.all([
    events(w), db.select().from(issues).where(eq(issues.companyId, w.companyId)).orderBy(issues.id),
    db.select().from(missions).where(eq(missions.companyId, w.companyId)).orderBy(missions.id),
    db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, w.companyId)).orderBy(heartbeatRuns.id),
    db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId)).orderBy(operatorDecisions.id),
    db.select().from(operatorDecisionContinuations).where(eq(operatorDecisionContinuations.companyId, w.companyId))
      .orderBy(operatorDecisionContinuations.id),
    db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId)).orderBy(activityLog.id),
    db.select().from(issueComments).where(eq(issueComments.companyId, w.companyId)).orderBy(issueComments.id),
    db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, w.companyId)).orderBy(agentWakeupRequests.id),
    db.select().from(workflowRuns).where(eq(workflowRuns.companyId, w.companyId)).orderBy(workflowRuns.id),
    db.select().from(workflowStepRuns).orderBy(workflowStepRuns.id),
  ]);
  async function get(w: World, status = 200, caller = w) {
    const before = await snapshot(w), emitted = vi.mocked(publishLiveEvent).mock.calls.length;
    const response = await request(app(caller)).get(`${url(w)}/current`);
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(await snapshot(w)).toEqual(before);
    expect(vi.mocked(publishLiveEvent).mock.calls).toHaveLength(emitted);
    return response.body;
  }

  // Plan:38–76,218: prose guides a caller; only the structured HTTP submission has authority.
  it.each([["oversight", "en"], ["unblock", "en"], ["unblock", "ko"]] as const)(
    "C08 %s/%s output guides first submission, lost-response replay and explicit replacement", async (kind, language) => {
      const w = await world(kind === "oversight");
      // Oversight human asks carry no legacy evidence exemption — seed the failed run +
      // unconsumed terminal diagnosis the structured admission evidence cites. Unblock worlds
      // without a workflow run keep covering the legacy source-issue exemption path.
      if (kind === "oversight") await admitTerminalFailure(w);
      const description = kind === "oversight"
        ? buildMainExecutorOversightDescription({ missionTitle: "C08", workflowName: "test" })
        : buildMissionOwnerUnblockDescription({ id: w.missionId, title: "C08" }, { id: w.sourceId,
          identifier: null, title: "Source", status: "blocked", assigneeAgentId: w.agentId }, { language });
      for (const field of ["resubmit", "requestKey", "schemaVersion: 1", "expectedCurrentLifetimeId", "HTTP 201", "hash", "heartbeat"])
        expect(description).toContain(field);
      expect(description).toContain(language === "ko" ? "응답 유실만으로 새 키를 자동 발급하지 마세요" : "Never automatically issue a new key after response loss");
      if (kind === "oversight") expect(description).toContain("Never include recoveryTarget on oversight submissions");
      const documented = description.match(/GET (\/api\/issues\/\{[^}]+\}\/owner-recovery\/decision\/current)/);
      expect(documented).not.toBeNull();
      const current = await request(app(w)).get(documented![1]!.replace(/\{[^}]+\}/, w.issueId));
      expect(current.status).toBe(200); expect(current.body.lifetimeId).toBeNull();
      const first = await post(w, keyed("caller-A", current.body.lifetimeId)); expect(first.status).toBe(201);
      expect(first.body.humanRequest).toEqual({ schemaVersion: 1, requestKey: "caller-A",
        expectedCurrentLifetimeId: first.body.lifetimeId });
      const recovered = await get(w); // Ignore the first response as a caller would after response loss.
      expect(recovered.requestKey).toBe("caller-A");
      expect((await post(w, recovered.resubmit)).body).toEqual(first.body);
      await answerPendingCard(w);
      const changed = await post(w, keyed("caller-B", recovered.lifetimeId));
      expect(changed.status).toBe(201); expect(changed.body.lifetimeId).not.toBe(first.body.lifetimeId);
      expect(changed.body.humanRequest.expectedCurrentLifetimeId).toBe(changed.body.lifetimeId);
      // [R2 2026-11-08] 대기 중인 카드가 있는 동안의 이전 키 재게시는 422 card_pending 이다.
      expect((await post(w, recovered.resubmit)).status).toBe(422);
      expect((await get(w)).requestKey).toBe("caller-B");
    });

  it("returns no current request without adopting stale checkout or writing anything", async () => {
    const w = await world();
    expect(await get(w)).toMatchObject({ lifetimeId: null, requestKey: null,
      anchorIssueId: w.issueId, recoveryNeeded: false, card: null, delivery: null, resubmit: null });
    expect((await db.select().from(issues).where(eq(issues.id, w.issueId)))[0]!.checkoutRunId).toBe(w.oldRunId);
  });

  it("POST preserves 201/original fields/audit and exposes the exact current replay envelope", async () => {
    const w = await world();
    await admitTerminalFailure(w);
    const body = { ...keyed("original-key"), evidence: evidenceOf(w) };
    const first = await post(w, body); expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ decision: "request_input", humanRequest: {
      schemaVersion: 1, requestKey: "original-key", expectedCurrentLifetimeId: first.body.lifetimeId } });
    expect(first.body.createdAt).toEqual(expect.any(String));
    expect(first.body.operatorDecisionId).toEqual(expect.any(String));
    const current = await get(w);
    expect(current).toMatchObject({ lifetimeId: first.body.lifetimeId, requestKey: "original-key",
      anchorIssueId: w.issueId, recoveryNeeded: true, delivery: null,
      card: { id: first.body.operatorDecisionId, sourceId: first.body.eventId, status: "pending" },
      resubmit: { ...body, humanRequest: first.body.humanRequest } });
    const replay = await post(w, current.resubmit); expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    const audit = (await db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId)))
      .filter((row) => row.action === "issue.owner_recovery_decision_submitted");
    expect(audit).toHaveLength(2);
    expect(audit.every((row) => row.entityId === w.issueId)).toBe(true);
    const next = { ...w, runId: randomUUID() };
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, w.runId));
    await db.insert(heartbeatRuns).values({ id: next.runId, companyId: w.companyId,
      agentId: w.agentId, issueId: w.issueId, status: "running" });
    expect((await get(w, 200, next)).resubmit).toEqual(current.resubmit);
    expect((await db.select().from(issues).where(eq(issues.id, w.issueId)))[0]!.checkoutRunId).toBe(w.runId);
  });

  it("returns only B after replacement and replays legacy moi1 through the structured current body", async () => {
    const w = await world(), a = await post(w);
    await answerPendingCard(w); // [R2] 카드 대기 중 교체 차단 — 답한 뒤 교체한다.
    const b = await post(w, keyed("B", a.body.lifetimeId, "B")); expect(b.status).toBe(201);
    expect(await get(w)).toMatchObject({ lifetimeId: b.body.lifetimeId, requestKey: "B",
      card: { id: b.body.operatorDecisionId }, resubmit: { reason: "B" } });
    const old = await post(w); expect(old.status).toBe(422); // [R2] 카드 대기 중 재요청 차단
    const legacy = await world(), first = await post(legacy, { decision: "request_input", reason: "legacy" });
    expect(first.status).toBe(201);
    const current = await get(legacy);
    expect(current.card.requestKey).toBe(`moi1:${first.body.eventId}`);
    expect((await post(legacy, current.resubmit)).body).toEqual(first.body);
  });

  it.each(["missing_pointer", "pointer_schema", "reference", "request_key", "anchor", "card", "link"])(
    "rejects %s damage instead of returning historical A or repairing state", async (damage) => {
      const w = await world(), a = await post(w);
      await answerPendingCard(w); // [R2] 카드 대기 중 교체 차단 — 답한 뒤 교체한다.
      const b = await post(w, keyed("B", a.body.lifetimeId, "B"));
      expect(b.status).toBe(201);
      const pointer = (await events(w)).find((row) => row.eventType === "owner_human_current_v1")!;
      const payload = pointer.payload as Record<string, unknown>;
      if (damage === "missing_pointer") await db.delete(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, pointer.id));
      if (damage === "pointer_schema") await db.update(workflowTransitionEvents).set({ payload: {} })
        .where(eq(workflowTransitionEvents.id, pointer.id));
      if (["reference", "request_key", "anchor"].includes(damage)) {
        const changed = damage === "reference" ? { lifetimeId: randomUUID() }
          : damage === "request_key" ? { requestKey: "wrong" } : { anchorIssueId: w.sourceId };
        await db.update(workflowTransitionEvents).set({ payload: { ...payload, ...changed } })
          .where(eq(workflowTransitionEvents.id, pointer.id));
      }
      if (damage === "card") await db.update(operatorDecisions).set({ sourceId: a.body.eventId })
        .where(eq(operatorDecisions.id, b.body.operatorDecisionId));
      if (damage === "link") {
        const link = (await events(w)).find((row) => row.idempotencyKey === `owner-human-card:v1:${b.body.lifetimeId}`)!;
        await db.update(workflowTransitionEvents).set({ payload: { ...(link.payload as object),
          operatorDecisionId: a.body.operatorDecisionId } }).where(eq(workflowTransitionEvents.id, link.id));
      }
      await get(w, 409);
    });

  it("denies another company/current non-owner and invalid heartbeat/source without writes", async () => {
    const w = await world(), foreign = await world(); await post(w);
    await get(w, 403, foreign);
    await get(w, 403, { ...w, agentId: foreign.agentId });
    await get(w, 409, { ...w, runId: foreign.runId });
    await db.update(issues).set({ originId: foreign.sourceId }).where(eq(issues.id, w.issueId));
    await get(w, 409);
    await expect(readOwnerHumanRequest({ db, companyId: w.companyId, issueId: w.issueId,
      actor: { actorType: "user", actorId: "board", agentId: null, runId: null } })).rejects.toMatchObject({ status: 403 });
  });

  it("uses actual oversight and durable tool-card/run/step scope, rejecting a broken step", async () => {
    const oversight = await world(true);
    await admitTerminalFailure(oversight);
    expect((await post(oversight)).status).toBe(201);
    expect((await get(oversight)).scope.target).toEqual({ kind: "oversight" });
    const w = await world(), workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId: w.companyId, name: "tool", stepsJson: [] });
    await insertFrozenWorkflowRun(db, { id: workflowRunId, workflowId, companyId: w.companyId,
      missionId: w.missionId, status: "failed" });
    await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "tool", status: "failed" });
    await db.insert(workflowTransitionEvents).values({ companyId: w.companyId, missionId: w.missionId,
      issueId: w.issueId, workflowRunId, workflowStepRunId: stepRunId, layer: "mission_owner_recovery",
      eventType: "owner_tool_recovery_target_v1", idempotencyKey: `owner-tool-card:${stepRunId}`,
      payload: { schemaVersion: 1, kind: "tool_step", workflowRunId, stepRunId } });
    // The mission now has a latest failed run, so the legacy evidence exemption no longer applies —
    // bind the unconsumed terminal diagnosis for this exact run as the admission evidence chain.
    await admitTerminalFailure(w, workflowRunId);
    const initialTarget = { kind: "tool_step" as const, workflowRunId, stepRunId, expectedAuthorityVersion: 0, expectedExecutionGeneration: 0, failedDispatchRequestId: null };
    expect((await post(w, { ...keyed(), recoveryTarget: initialTarget })).status).toBe(201);
    expect((await get(w)).scope.target).toEqual({ kind: "tool_step", workflowRunId, stepRunId });
    const [[mission], [source], [run], [stepRun]] = await Promise.all([
      db.select().from(missions).where(eq(missions.id, w.missionId)),
      db.select().from(issues).where(eq(issues.id, w.sourceId)),
      db.select().from(workflowRuns).where(eq(workflowRuns.id, workflowRunId)),
      db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId)),
    ]);
    const facts = await loadToolRecoveryBriefFacts(db, { mission: mission!, oversightIssue: source!,
      run: run!, stepRun: stepRun!, step: null, workflowName: "tool" });
    for (const language of ["en", "ko"] as const) {
      const text = buildToolStepRecoveryDescription({ marker: "C08", missionTitle: "C08", workflowName: "tool",
        workflowRunId, stepId: "tool", displayStepName: "tool", toolNames: [], facts: { ...facts, language },
        classification: { className: "auth_missing", retryPolicy: "do_not_retry_until_auth_configured",
          rationale: "missing", requiredAction: "human", evidence: ['token="C08_SECRET"'] } });
      expect(text).toContain("GET /api/issues/{this owner-action issue id}/owner-recovery/decision/current");
      expect(text).toContain(JSON.stringify(facts.recoveryTarget, null, 2)); expect(text).not.toContain("C08_SECRET");
      for (const field of ["resubmit", "requestKey", "schemaVersion: 1", "expectedCurrentLifetimeId", "HTTP 201"])
        expect(text).toContain(field);
      expect(text).toContain(language === "ko" ? "응답 유실만으로 새 키를 자동 발급하지 마세요" : "Never automatically issue a new key after response loss");
    }
    const current = await get(w);
    await answerPendingCard(w); // [R2] 카드 대기 중 교체 차단 — 답한 뒤 tool-step 스코프으로 교체한다.
    const submitted = await post(w, { ...keyed("tool-key", current.lifetimeId),
      recoveryTarget: facts.recoveryTarget });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(201);
    const replay = await get(w); expect(replay.resubmit.recoveryTarget).toEqual(facts.recoveryTarget);
    expect((await post(w, replay.resubmit)).body).toEqual(submitted.body);
    await db.delete(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    await get(w, 409);
  });

  it("reports real resolution/continuation separately from recovery completion", async () => {
    const w = await world(), first = await post(w); expect(first.status).toBe(201);
    await operatorDecisionWriteService(db).resolve(first.body.operatorDecisionId,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "확인" }, "board");
    const current = await get(w);
    expect(current).toMatchObject({ recoveryNeeded: true, card: { status: "resolved" },
      delivery: { state: "pending", generation: 1, attemptCount: 0, wakeupRequestId: null, acceptedAt: null } });
    expect(current.resubmit.humanRequest.requestKey).toBe("A");
  });

  // Card materialization moved inside the submission's single mission-lock transaction
  // (post-commit card creation no longer exists), so a card-write failure now fails closed
  // atomically: the shaped 500 surfaces and no partial request facts survive the rollback.
  // Recovery is the exact resubmission of the same keyed body, which commits request+card together.
  it("card-write failure fails closed atomically; exact POST resubmission recovers", async () => {
    const w = await world();
    await admitTerminalFailure(w);
    vi.mocked(createMissionOwnerHumanInputDecisionCard).mockRejectedValueOnce(new Error("injected card write failure"));
    await expect(submitMissionOwnerDecision({ db, issueId: w.issueId, data: { ...keyed(), evidence: evidenceOf(w) },
      actor: { actorType: "agent", actorId: w.agentId, agentId: w.agentId, runId: w.runId } }))
      .rejects.toMatchObject({ status: 500, details: { code: "mission_owner_human_input_card_failed" } });
    // Atomic rollback — no partial durable state: no decision events, no card rows at all.
    expect(await events(w)).toEqual([]);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId))).toEqual([]);
    const current = await get(w); // GET still writes nothing (snapshot equality inside the helper).
    expect(current.card).toBeNull(); expect(current.recoveryNeeded).toBe(false); expect(current.lifetimeId).toBeNull();
    const repaired = await post(w, keyed()); expect(repaired.status).toBe(201);
    expect(repaired.body.operatorDecisionId).toEqual(expect.any(String));
    expect((await get(w)).card.id).toBe(repaired.body.operatorDecisionId);
  });

  it("preserves nonhuman response and guard-before-validation for all three existing POST routes", async () => {
    const w = await world(), plain = await post(w, { decision: "no_action_waiting" });
    expect(plain.status).toBe(201);
    expect(Object.keys(plain.body).sort()).toEqual(["createdAt", "decision", "eventId"]);
    for (const suffix of ["decision", "replacement", "execute"]) {
      const path = `/api/issues/${w.issueId}/owner-recovery/${suffix}`;
      expect((await request(app(w, true)).post(path).send({})).status).toBe(403);
      expect((await request(app(w)).post(path).send({})).status).toBe(400);
    }
    const before = await snapshot(w);
    expect((await request(app(w, true)).get(`${url(w)}/current`)).status).toBe(200);
    expect(await snapshot(w)).toEqual(before);
  });
});
