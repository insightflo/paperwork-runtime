// C08 adopted plan:103–118,214 is the oracle: one current lifetime/card, immutable exact
// replay and post-commit recovery; replacement must reject both delayed create and old replay.
// Initial fixtures have no cards/bindings. All successful cards below use the real create writer.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisionContinuations, operatorDecisions, workflowTransitionEvents, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { lockOwnerHumanRequestAuthority } from "../services/missions/owner-human-request-authority.js";
import { closeOwnerHumanRequest, saveOwnerHumanRequest, type OwnerHumanCurrentRecord } from "../services/missions/owner-human-request-state.js";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { buildMissionOwnerHumanInputDecisionCard, createMissionOwnerHumanInputDecisionCard,
  type MissionOwnerHumanInputCardSpec } from "../services/missions/mission-owner-human-input-card.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { publishLiveEvent } from "../services/live-events.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type World = { companyId: string; missionId: string; agentId: string;
  ownerActionIssueId: string; heartbeatRunId: string; sourceId: string };

describeDb("C08 current lifetime card creation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let other: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("c08-owner-card-");
    db = createDb(database.connectionString);
    other = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await other?.$client.end({ timeout: 5 });
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function world(): Promise<World> {
    const w = { companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(),
      ownerActionIssueId: randomUUID(), heartbeatRunId: randomUUID(), sourceId: randomUUID() };
    await db.insert(companies).values({ id: w.companyId, name: "C08 card", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId,
      ownerAgentId: w.agentId, title: "C08 card", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceId, companyId: w.companyId, missionId: w.missionId, title: "Source", status: "blocked" },
      { id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId, title: "Owner action",
        status: "in_progress", assigneeAgentId: w.agentId, originKind: "mission_main_executor_unblock", originId: w.sourceId },
    ]);
    await db.insert(heartbeatRuns).values({ id: w.heartbeatRunId, companyId: w.companyId,
      agentId: w.agentId, issueId: w.ownerActionIssueId, status: "running" });
    return w;
  }
  const authority = (w: World) => ({ companyId: w.companyId, missionId: w.missionId,
    ownerActionIssueId: w.ownerActionIssueId, agentId: w.agentId, heartbeatRunId: w.heartbeatRunId });
  async function write(w: World, key = "A", expected: string | null = null, connection = db) {
    return connection.transaction(async (tx) => {
      const auth = await lockOwnerHumanRequestAuthority(tx, authority(w));
      const submission = { decision: "request_input" as const, reason: key, nextAction: "사람 확인", evidence: "원천 근거" };
      const original = await recordMissionOwnerDecision({ db: tx, issue: {
        id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId,
      }, submission, sourceIssueId: w.sourceId, heartbeatRunId: w.heartbeatRunId });
      return saveOwnerHumanRequest(auth, { schemaVersion: 1, requestKey: key,
        expectedCurrentLifetimeId: expected, identityMode: "keyed", decisionEventId: original.eventId, submission });
    });
  }
  const spec = (saved: OwnerHumanCurrentRecord): MissionOwnerHumanInputCardSpec => ({
    ...saved.lifetime.cardInput, lifetimeId: saved.lifetime.lifetimeId,
  });
  const create = (saved: OwnerHumanCurrentRecord, connection = db) =>
    createMissionOwnerHumanInputDecisionCard(connection, spec(saved));
  const cards = (w: World) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
  const links = (w: World) => db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.eventType, "owner_human_card_v1")));
  const alerts = (w: World) => vi.mocked(publishLiveEvent).mock.calls.filter(([event]) =>
    event.companyId === w.companyId && event.type === "operator_decision.created");

  it("commits exactly one actual card and binding across two database connections", async () => {
    const w = await world(), saved = await write(w);
    expect(await cards(w)).toHaveLength(0);
    expect(await links(w)).toHaveLength(0);
    const results = await Promise.all([create(saved), create(saved, other)]);
    expect(results.map((value) => value.replayed).sort()).toEqual([false, true]);
    expect(results[0]!.decision.id).toBe(results[1]!.decision.id);
    const [card] = await cards(w), binding = await links(w);
    expect(await cards(w)).toHaveLength(1);
    expect(card!.requestKey).toBe(`moi2:${saved.lifetime.lifetimeId}`);
    expect(card!.sourceId).toBe(saved.lifetime.decisionEventId);
    expect(card!.issueId).toBe(w.ownerActionIssueId);
    expect(binding).toHaveLength(1);
    expect(binding[0]!.payload).toEqual({ schemaVersion: 1, kind: "owner_human_card_v1",
      lifetimeId: saved.lifetime.lifetimeId, decisionEventId: saved.lifetime.decisionEventId,
      operatorDecisionId: card!.id });
    expect(alerts(w)).toHaveLength(1);
  });

  it("replays the immutable input after open status/display changes and heartbeat completion", async () => {
    const w = await world(), saved = await write(w), first = await create(saved);
    await db.update(issues).set({ status: "blocked", title: "New display" }).where(eq(issues.id, w.ownerActionIssueId));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, w.heartbeatRunId));
    const again = await create(saved);
    expect(again.replayed).toBe(true);
    expect(again.decision.id).toBe(first.decision.id);
    expect(again.decision.definition).toEqual(first.decision.definition);
    expect(again.decision.sourceContext.targetSnapshot?.issueStatus).toBe("in_progress");
    expect(await cards(w)).toHaveLength(1);
    expect(alerts(w)).toHaveLength(1);
  });

  it("rolls back a failed post-ledger card transaction and recovers the exact same lifetime/key/input", async () => {
    const w = await world(), saved = await write(w);
    const before = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, w.companyId));
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce((callback) => transaction(async (tx) => {
      await callback(tx);
      throw new Error("card transaction interrupted");
    }));
    try {
      await expect(create(saved)).rejects.toThrow("card transaction interrupted");
    } finally { spy.mockRestore(); }
    expect(await cards(w)).toHaveLength(0);
    expect(await links(w)).toHaveLength(0);
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId))).toHaveLength(0);
    expect(await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, w.companyId))).toEqual(before);
    expect(alerts(w)).toHaveLength(0);
    const resubmitted = await write(w);
    expect(resubmitted).toEqual(saved);
    const recovered = await create(resubmitted);
    expect(recovered.replayed).toBe(false);
    expect(recovered.decision.requestKey).toBe(`moi2:${saved.lifetime.lifetimeId}`);
    expect(recovered.decision.sourceId).toBe(saved.lifetime.decisionEventId);
    expect((await create(saved)).decision.id).toBe(recovered.decision.id);
    expect(await links(w)).toHaveLength(1);
    expect(alerts(w)).toHaveLength(1);
  });

  it("rejects delayed creation and the fast replay of replaced lifetimes", async () => {
    const w = await world(), a = await write(w), b = await write(w, "B", a.lifetime.lifetimeId);
    await expect(create(a)).rejects.toMatchObject({ status: 409 });
    expect(await cards(w)).toHaveLength(0);
    const old = await create(b), c = await write(w, "C", b.lifetime.lifetimeId);
    await expect(create(b)).rejects.toMatchObject({ status: 409 });
    expect((await cards(w))[0]!.id).toBe(old.decision.id);
    // [교체 회수 2026-11-30 7c6763d3] lifetime C 가 B 를 교체하는 같은 트랜잭션에서 B 의 pending 카드는
    //   superseded_by_current_lifetime 사유로 자동 회수(cancelled)된다 — 사람 resolve/reject 나 행 삭제가
    //   아니라 구조화 사유를 남기는 취소다. 카드 행·식별자는 보존되고 재생성된 C 카드는 새 id 를 갖는다.
    expect((await cards(w))[0]!.status).toBe("cancelled");
    const cancellation = (await db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId)))
      .find((row) => row.action === "operator_decision.cancelled" && row.entityId === old.decision.id);
    expect(cancellation?.details).toMatchObject({
      reason: "superseded_by_current_lifetime",
      operatorDecisionId: old.decision.id,
      nextLifetimeId: c.lifetime.lifetimeId,
    });
    const current = await create(c);
    expect(current.decision.id).not.toBe(old.decision.id);
    expect(await cards(w)).toHaveLength(2);
    expect(await links(w)).toHaveLength(2);
  });

  it("rechecks currentness in the catch replay after another connection replaces the lifetime", async () => {
    const w = await world(), a = await write(w);
    await create(a);
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction").mockImplementationOnce(async (callback) => {
      await transaction(callback);
      await write(w, "B", a.lifetime.lifetimeId, other);
      throw new Error("response lost after replacement");
    });
    try {
      await expect(create(a)).rejects.toMatchObject({ status: 409 });
    } finally { spy.mockRestore(); }
    expect(await cards(w)).toHaveLength(1);
    expect(await links(w)).toHaveLength(1);
    expect(alerts(w)).toHaveLength(1);
  });

  it.each(["owner", "mission", "anchor", "origin", "pointer", "input", "scope"] as const)(
    "rejects current %s mismatches before creating a card", async (damage) => {
      const w = await world(), saved = await write(w);
      let input = buildMissionOwnerHumanInputDecisionCard(spec(saved));
      if (damage === "owner") {
        const id = randomUUID();
        await db.insert(agents).values({ id, companyId: w.companyId, name: "New owner" });
        await db.update(missions).set({ ownerAgentId: id }).where(eq(missions.id, w.missionId));
      } else if (damage === "mission") {
        await db.update(missions).set({ status: "cancelled" }).where(eq(missions.id, w.missionId));
      } else if (damage === "anchor") {
        await db.update(issues).set({ originId: null }).where(eq(issues.id, w.ownerActionIssueId));
      } else if (damage === "origin") {
        await db.update(workflowTransitionEvents).set({ payload: { ...saved.lifetime.submission, schemaVersion: 2 } })
          .where(eq(workflowTransitionEvents.id, saved.lifetime.decisionEventId));
      } else if (damage === "pointer") {
        await db.update(workflowTransitionEvents).set({ payload: { ...saved.pointer, lifetimeId: randomUUID() } })
          .where(eq(workflowTransitionEvents.id, saved.pointerEventId));
      } else if (damage === "input") {
        input = { ...input, title: "Different immutable card input" };
      } else {
        input = { ...input, sourceContext: { ...input.sourceContext, missionId: randomUUID() } };
      }
      await expect(operatorDecisionWriteService(db).create(w.companyId, input, { type: "agent", id: w.agentId }))
        .rejects.toMatchObject({ status: 409 });
      expect(await cards(w)).toHaveLength(0);
      expect(await links(w)).toHaveLength(0);
    });

  it.each(["link", "card", "unbound-card", "missing-card"] as const)(
    "rejects a damaged actual %s on replay without adopting or resurrecting it", async (damage) => {
      const w = await world(), saved = await write(w), first = await create(saved);
      const [link] = await links(w);
      if (damage === "link") {
        await db.update(workflowTransitionEvents).set({ payload: { ...link!.payload, operatorDecisionId: randomUUID() } })
          .where(eq(workflowTransitionEvents.id, link!.id));
      } else if (damage === "card") {
        await db.update(operatorDecisions).set({ sourceId: randomUUID() }).where(eq(operatorDecisions.id, first.decision.id));
      } else if (damage === "unbound-card") {
        await db.delete(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, link!.id));
      } else {
        await db.delete(operatorDecisions).where(eq(operatorDecisions.id, first.decision.id));
      }
      await expect(create(saved)).rejects.toMatchObject({ status: 409 });
      expect(await cards(w)).toHaveLength(damage === "missing-card" ? 0 : 1);
      expect(alerts(w)).toHaveLength(1);
    });

  it("rejects a closed lifetime and cross-company/requester impersonation", async () => {
    const w = await world(), saved = await write(w), foreign = await world();
    await expect(operatorDecisionWriteService(db).create(foreign.companyId,
      buildMissionOwnerHumanInputDecisionCard(spec(saved)), { type: "agent", id: w.agentId }))
      .rejects.toMatchObject({ status: 403 });
    await expect(operatorDecisionWriteService(db).create(w.companyId,
      buildMissionOwnerHumanInputDecisionCard(spec(saved)), { type: "user", id: "board" }))
      .rejects.toMatchObject({ status: 409 });
    await db.transaction(async (tx) => {
      const auth = await lockOwnerHumanRequestAuthority(tx, { ...authority(w), purpose: "settle" });
      await tx.update(issues).set({ status: "done" }).where(eq(issues.id, w.sourceId));
      await closeOwnerHumanRequest(auth, saved.lifetime.lifetimeId);
    });
    await expect(create(saved)).rejects.toMatchObject({ status: 409 });
    expect(await cards(w)).toHaveLength(0);
  });

  it("resolves only the current lifetime card and keeps an exact resolved replay idempotent", async () => {
    const w = await world(), a = await write(w), old = await create(a);
    const b = await write(w, "B", a.lifetime.lifetimeId);
    const result = { actionId: "approve", selectedOptionIds: ["approve"], comment: "approved" };
    // [교체 회수 2026-11-30 7c6763d3] B 가 A 를 교체하는 같은 트랜잭션에서 A 의 pending 카드는
    //   superseded_by_current_lifetime 사유로 자동 회수된다 — 잘못된 키/연결 손상 없는 정상 카드가
    //   비현재 pending 으로 남는 경로는 없다. resolve 거부가 아니라 런타임 회수가 1차 방어선이다.
    expect((await cards(w)).find((card) => card.id === old.decision.id)!.status).toBe("cancelled");
    // 회수된 카드의 resolve 는 409 로 거부되고 행을 바꾸지 않는다(취소 유지, 결과 없음).
    await expect(operatorDecisionWriteService(db).resolve(old.decision.id, result, "board"))
      .rejects.toMatchObject({ status: 409 });
    const afterRejectedResolve = (await cards(w)).find((card) => card.id === old.decision.id)!;
    expect(afterRejectedResolve.status).toBe("cancelled");
    expect(afterRejectedResolve.result).toBeNull();
    // 현재 lifetime 카드는 정상 생성·resolve 된다.
    const current = await create(b);
    const resolved = await operatorDecisionWriteService(db).resolve(current.decision.id, result, "board");
    expect(resolved).toMatchObject({ applied: true, decision: { status: "resolved" } });
    // 심층 방어(resolve 경로 stale 가드)는 회수를 빠져나간 비현재 pending 카드만 겨냥한다 — 실운영에서
    //   그 상태는 키/연결 손상으로만 발생한다. 회수 전 상태(7c6763d3 이전과 동일)를 직접 복원해
    //   손상-회피 계열 fixture 를 만든다(이미 resolve 된 현재 카드가 있어 pending 1장 인덱스와 충돌하지 않는다).
    await db.update(operatorDecisions).set({ status: "pending", cancelledAt: null })
      .where(eq(operatorDecisions.id, old.decision.id));
    // 교체된 현재 수명의 카드가 존재하는 한 과거 카드는 바인딩 권위 단계에서 먼저 걸린다 —
    //   generic mismatch 409 가 deep-stale 가드보다 앞선 1차 거부다.
    await expect(operatorDecisionWriteService(db).resolve(old.decision.id, result, "board"))
      .rejects.toMatchObject({ status: 409, details: { reason: "owner_human_request_card_mismatch" } });
    expect((await cards(w)).find((card) => card.id === old.decision.id)!.status).toBe("pending");
    await db.update(operatorDecisions).set({ sourceType: "ordinary" })
      .where(eq(operatorDecisions.id, old.decision.id));
    await expect(operatorDecisionWriteService(db).resolve(old.decision.id, result, "board"))
      .rejects.toMatchObject({ status: 409, details: { code: "owner_human_decision_stale" } });
    expect(await db.select().from(operatorDecisionContinuations)
      .where(eq(operatorDecisionContinuations.operatorDecisionId, old.decision.id))).toHaveLength(0);
    await db.update(operatorDecisions).set({ sourceType: old.decision.sourceType })
      .where(eq(operatorDecisions.id, old.decision.id));
    await db.update(operatorDecisions).set({ requestKey: `moi1:${a.lifetime.decisionEventId}` })
      .where(eq(operatorDecisions.id, old.decision.id));
    await expect(operatorDecisionWriteService(db).resolve(old.decision.id, result, "board"))
      .rejects.toMatchObject({ status: 409, details: { code: "owner_human_decision_stale" } });
    expect((await cards(w)).find((card) => card.id === old.decision.id)!.status).toBe("pending");
    // 이미 resolve 된 현재 카드는 교체 회수 대상이 아니며 멱등 replay 는 그대로다.
    await write(w, "C", b.lifetime.lifetimeId);
    expect(await operatorDecisionWriteService(db).resolve(current.decision.id, result, "board"))
      .toMatchObject({ applied: false, decision: { status: "resolved" } });
  });

  it("preserves moi1, structured options, generic create/replay and their return/alert contracts", async () => {
    const w = await world(), saved = await write(w);
    const { lifetimeId: _lifetime, ...legacy } = spec(saved);
    const first = await createMissionOwnerHumanInputDecisionCard(db, legacy);
    expect(first.replayed).toBe(false);
    expect(first.decision.requestKey).toBe(`moi1:${saved.lifetime.decisionEventId}`);
    expect(first.decision.definition.options.map((option) => option.id)).toEqual(["approve", "hold", "reject"]);
    expect(first.decision.definition.comment.mode).toBe("required");
    expect((await createMissionOwnerHumanInputDecisionCard(db, legacy)).replayed).toBe(true);
    expect(await operatorDecisionWriteService(db).resolve(first.decision.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "legacy" }, "board"))
      .toMatchObject({ applied: true, decision: { status: "resolved" } });
    const structuredDecision = await recordMissionOwnerDecision({ db, issue: {
      id: w.ownerActionIssueId, companyId: w.companyId, missionId: w.missionId,
    }, submission: { decision: "request_input", reason: "구조화 선택지 검증", nextAction: "선택지 확인", evidence: "구조화 이벤트 근거" },
    sourceIssueId: w.sourceId, heartbeatRunId: w.heartbeatRunId });
    const structured = { ...legacy, decisionEventId: structuredDecision.eventId, structuredOptions: [{ id: "check", label: "확인" }] };
    expect((await createMissionOwnerHumanInputDecisionCard(db, structured)).decision.definition.options[0]!.id).toBe("check");
    const generic = { ...buildMissionOwnerHumanInputDecisionCard(legacy),
      requestKey: "ordinary", sourceType: "ordinary", sourceId: "ordinary" };
    const normal = await operatorDecisionWriteService(db).create(w.companyId, generic, { type: "user", id: "board" });
    expect(normal.replayed).toBe(false);
    expect((await operatorDecisionWriteService(db).create(w.companyId, generic, { type: "user", id: "board" })).replayed).toBe(true);
    expect(await links(w)).toHaveLength(0);
    expect(alerts(w)).toHaveLength(3);
  });
});
