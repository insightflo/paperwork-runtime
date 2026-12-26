// server/src/__tests__/owner-retry-transient-outage.integration.test.ts
//
// [S2-5 bounded transient-outage retry] 무-reset 429 장애에서 grace auto retry 소진 뒤 감독이
//   `owner_action_decision_already_applied` 만 반복하며 침묵하던 회귀 테스트(brief s2-5 참조).
//   (A) 모듈 레벨: phase 함수를 임베디드 PG 시드로 직접 호출. (B) 전체 경로는
//   provider-outage-replay 드라이버(live 회복 레인 전부)로 리플레이한다 — 본 파일 고유 full-path
//   fixture 는 없다(note 20:26). 시드는 실제 시계, 장애 tick 축은 fake Date; 성공 run 은 run 자신의
//   신원으로 workflow API 를 통해 결과를 제출한다(live agent 동등 규약).
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  operatorDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";
import {
  phaseInput,
  seedFailedRun,
  seedGenerationMarker,
  seedNonFailedRun,
  seedPhaseWorld,
  seedSourceWake,
  seedStaleNativeRunCard,
  type ModuleWorld,
  type TransientOutagePhaseModule,
} from "./helpers/owner-retry-transient-outage-phase-fixtures.js";
import {
  alignMissionUnblockIssues,
  companyCards,
  createLiveDriver,
  installOutageAdapter,
  maxAttemptUsed,
  missionScopedCards,
  NO_FALLBACK_CONFIG,
  plain429,
  pollWithAction,
  PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS,
  readIssue,
  readStep,
  runsForAgent,
  seedCompany,
  seedPair,
  waitCompanyRunsSettled,
  type LiveDriver,
  type OperatorDecisionRow,
} from "./helpers/provider-outage-replay-driver.js";
import {
  alignNewFailedRunTimestamps,
  invokeStepIssue,
  seedMultiStepOutageMission,
} from "./helpers/owner-retry-transient-outage-live-helpers.js";

const executeSpy = vi.fn();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

const permanent401 = "401 provider_auth_failed: invalid api key";

// 2026-12-26 17:51 라이브 인스턴스 설정(note 17:51) — 켜진 것/꺼진 것을 모두 명시한다.
const LIVE_EXPERIMENTAL_SETTINGS = {
  enableHeartbeatFinalizationV1: true,
  enableKnowledgePatternInjection: true,
  enableQaRebindRecoveryV1: true,
  enableRunRecoveryServiceV1: true,
  enableRunReopenGuardV1: true,
  enableRunTerminalBoundaryV1: true,
  enableWorkProductBindingV1: true,
  enableWorkProductSelectorRejectV1: true,
  enableIsolatedWorkspaces: false,
  enableResumeReviewReliefV1: false,
  enableStaleSourceIssueWakeupV1: false,
} as const;

let db!: Db;
let instance: EmbeddedPostgresInstance | null = null;
let dataDir = "";
let nowMs = 0;

function at(ms: number): number {
  nowMs = ms;
  vi.setSystemTime(new Date(ms));
  return ms;
}
function beginScenario(): number {
  nowMs = Date.now();
  return nowMs;
}
function beginOutageClock(startAtMs: number): void {
  vi.useFakeTimers({ toFake: ["Date"], now: startAtMs });
  nowMs = startAtMs;
}

// ─────────────────────── 공통 판독 헬퍼(Part A·B 공유) ───────────────────────

type CardRow = OperatorDecisionRow;

async function missionCards(db: Db, companyId: string, missionId: string): Promise<CardRow[]> {
  return missionScopedCards(await companyCards(db, companyId), missionId);
}
function humanInputCards(cards: CardRow[]): CardRow[] {
  return cards.filter((card) => card.sourceType === "mission_owner_human_input");
}
async function transientOutageCardMarkers(db: Db, companyId: string, missionId: string) {
  return db.select({
    id: workflowTransitionEvents.id, idempotencyKey: workflowTransitionEvents.idempotencyKey, createdAt: workflowTransitionEvents.createdAt,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    eq(workflowTransitionEvents.missionId, missionId),
    eq(workflowTransitionEvents.eventType, "mission_owner_transient_outage_card"),
  ));
}
async function generationMarkers(db: Db, companyId: string, baseKey: string) {
  const rows = await db.select({
    idempotencyKey: workflowTransitionEvents.idempotencyKey, toStatus: workflowTransitionEvents.toStatus,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    sql`${workflowTransitionEvents.idempotencyKey} like ${`${baseKey}:gen%`}`,
  ));
  return rows;
}

/** [baseKey 실체 조회] unblock owner action issue id 는 감독이 mint 한 것이라 미리 알 수 없다 — DB 에서 읽는다. */
async function missionUnblockBaseKeys(db: Db, companyId: string, missionId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: issues.id, originId: issues.originId }).from(issues).where(and(
    eq(issues.companyId, companyId),
    eq(issues.missionId, missionId),
    eq(issues.originKind, "mission_main_executor_unblock"),
  ));
  return new Map(rows.map((row) => [
    row.id,
    `mission-owner-decision-wakeup:${missionId}:${row.id}:${row.originId ?? "none"}:retry_source_issue`,
  ]));
}

/** [advisor pointer 5] 새로 관측된 실패 계열 run 의 DB-clock createdAt 을 fake 축에 한 번 정렬한다 —
 *  마커·카드 행은 alignLiveDbClockRows 가 fake 로 맞추므로, 실패 run 도 같은 축이어야 모듈의
 *  증거 창(dispatch 이후 실패)과 20분 게이트가 실제로 작동한다. 재정렬하지 않는다(시간 흐름 보존). */
async function alignNewFailedRuns(companyId: string, aligned: Set<string>): Promise<void> {
  await alignNewFailedRunTimestamps(db, companyId, aligned);
}

/** [tick 규약] at() 으로 fake 시계를 옮긴 뒤 라이브 드라이버 전체 레인을 1회 실행하고, 새 실패 run 과
 *  queued run 의 시계를 정렬한다. 모든 전체 경로 테스트가 이 규약만 쓴다(시나리오 전용 레인 없음). */
async function liveTick(driver: LiveDriver, companyId: string, t0: number, minute: number,
  alignedFailed: Set<string>) {
  at(t0 + minute * 60_000);
  const summary = await driver.tick(companyId, new Date(nowMs));
  await alignNewFailedRuns(companyId, alignedFailed);
  return summary;
}

beforeAll(async () => {
  const started = await startTempDatabase();
  db = createDb(started.connectionString);
  instance = started.instance;
  dataDir = started.dataDir;
  process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
  process.env.PAPERCLIP_INSTANCE_ID = "owner-retry-transient-outage-test";
  await db.insert(instanceSettings)
    .values({ singletonKey: "default", experimental: LIVE_EXPERIMENTAL_SETTINGS })
    .onConflictDoNothing();
}, 120_000);

afterEach(() => {
  executeSpy.mockReset();
  globalUsageLimitGate.clear();
  globalProviderPacingTracker.clear();
  vi.useRealTimers();
});

afterAll(async () => {
  await pollWithAction(
    async () => undefined,
    async () => {
      const live = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(inArray(heartbeatRuns.status, ["queued", "claimed", "running"]));
      return live.length === 0;
    },
    10_000,
    "heartbeat runs to drain before teardown",
  ).catch(() => undefined);
  // 원래 없던 환경변수는 문자열 "undefined" 가 아니라 delete 로 복원한다.
  if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = originalPaperclipHome;
  if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
  else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
  await instance?.stop();
  if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true });
});
describe("owner retry transient outage module phase (embedded PostgreSQL)", () => {
  it("redispatches a claimed-but-not-dispatched generation without burning the next one", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Redispatch", t0);
    const failedAt = t0 - 30 * 60_000;
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: failedAt });
    // gen1 이 claim 됐지만(실패 상태로 기록) 발사되지 않은 상태.
    await seedGenerationMarker(db, world, 1, "failed", failedAt - 10 * 60_000);
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.handled).toBe(true);
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_generation_redispatched");
    // 같은 세대 키로 재발사 — 세대 2 를 새로 소모하지 않는다.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ idempotencyKey: `${world.baseKey}:gen1`, decisionCommentId: null });
    const markers = await db.select({ toStatus: workflowTransitionEvents.toStatus })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${world.baseKey}:gen1`),
      ));
    expect(markers.map((row) => row.toStatus)).toContain("dispatched");
    const gen2 = await generationMarkers(db, world.companyId, world.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${world.baseKey}:gen2`)).toHaveLength(0);
  }, 30_000);

  it("dispatches nothing for a non-transient failure", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "NonTransient", t0);
    await seedFailedRun(db, world, { errorText: permanent401, errorCode: "provider_auth_failed", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch,
    }));
    expect(phase).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await generationMarkers(db, world.companyId, world.baseKey)).toHaveLength(0);
    expect(await transientOutageCardMarkers(db, world.companyId, world.missionId)).toHaveLength(0);
  }, 30_000);

  it("two concurrent ticks dispatch one generation once", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Concurrent", t0);
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const input = () => phaseInput(db, world, { now: new Date(t0), dispatch: dispatch });
    const [a, b] = await Promise.all([
      runOwnerRetryTransientOutagePhase(await input()),
      runOwnerRetryTransientOutagePhase(await input()),
    ]);
    const handled = [a, b].filter((phase) => phase !== null && phase.handled);
    expect(handled.length).toBeGreaterThanOrEqual(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const gen1 = await db.select({ id: workflowTransitionEvents.id, toStatus: workflowTransitionEvents.toStatus })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${world.baseKey}:gen1`),
      ));
    expect(gen1).toHaveLength(1);
    expect(gen1[0]!.toStatus).toBe("dispatched");
    const gen2 = await generationMarkers(db, world.companyId, world.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${world.baseKey}:gen2`)).toHaveLength(0);
  }, 30_000);

  it("when the bound is exhausted the phase raises exactly one mission card, releases the claim if the escalation fails, and a later outage can raise a card again", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Episode", t0);
    // bound 4 세대가 모두 발사된 상태 + gen4 이후 transient 실패(30분 경과).
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch: dispatch,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.handled).toBe(true);
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    expect(dispatch).not.toHaveBeenCalled(); // bound 소진 — 세대 5 발사 없음
    let cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(1);
    let markers = await transientOutageCardMarkers(db, world.companyId, world.missionId);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.idempotencyKey).toBe(`mission-owner-transient-outage-card:${world.missionId}:0`);

    // 같은 상태 재호출 — 이미 claim 된 마커가 있으므로 카드 1장 유지.
    const repeat = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0 + 60_000), dispatch: dispatch,
    }));
    expect(repeat!.handled).toBe(true);
    cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(1);

    // 사람이 카드를 해결 → episode 증가. 이후 별도 outage(새 실패 증거)에서 같은 미션이 다시 카드를 올린다.
    //   [rework 1] 실패 workflow_runs 행을 심지 않는다 — 생산 경로(native run 은 running 유지)에서도
    //   newFailureEvidence(마지막 실패 run)만으로 재개약이 열려야 한다.
    await db.update(operatorDecisions)
      .set({ status: "resolved", resolvedAt: new Date(t0 + 5 * 60_000), resolvedByUserId: "test-resolver", result: { optionId: "retry-later", selectedAt: new Date(t0 + 5 * 60_000).toISOString() }, updatedAt: new Date(t0 + 5 * 60_000) })
      .where(eq(operatorDecisions.id, cards[0]!.id));
    const t2 = t0 + 2 * 60 * 60_000;
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t2 - 30 * 60_000 });
    const second = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t2), dispatch: dispatch,
    }));
    expect(second!.handled).toBe(true);
    expect(second!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    cards = humanInputCards(await missionCards(db, world.companyId, world.missionId));
    expect(cards).toHaveLength(2);
    markers = await transientOutageCardMarkers(db, world.companyId, world.missionId);
    expect(markers.map((row) => row.idempotencyKey).sort()).toEqual([
      `mission-owner-transient-outage-card:${world.missionId}:0`,
      `mission-owner-transient-outage-card:${world.missionId}:1`,
    ]);
  }, 60_000);

  // [lead reading 1] bound 소진 직후, gen4 dispatch 이전의 옛 실패는 gen4 의 결과가 아니다 —
  //   gen4 의 run 이 아직 실패하지 않았으면 카드를 올리면 안 된다(증거 창이 카드 경로에도 적용).
  it("does not raise the bound card from a transient failure older than the last dispatched generation", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "EvidenceWindow", t0);
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    // gen4 dispatch(t0-5h)보다 오래된 실패 — gen4 의 run 은 아직 실패하지 않았다.
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 5.5 * 60 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(phase).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await transientOutageCardMarkers(db, world.companyId, world.missionId)).toHaveLength(0);
    expect(humanInputCards(await missionCards(db, world.companyId, world.missionId))).toHaveLength(0);
  }, 30_000);

  // [lead reading 2] dispatch 이후의 최신 run 이 성공/취소면, 그보다 오래된 실패가 재시도나 카드를
  //   이끌어서는 안 된다 — 최신 run 이 실패일 때만 진행한다.
  it("does not retry or raise the card when the newest run succeeded or was cancelled", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    // bound 소진 + 실패(t0-30분) + 더 새로운 성공 run(t0-10분) — 카드 금지.
    const succeededWorld = await seedPhaseWorld(db, "NewestSucceeded", t0);
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, succeededWorld, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, succeededWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedNonFailedRun(db, succeededWorld, { status: "succeeded", createdAtMs: t0 - 10 * 60_000 });
    const dispatchSucceeded = vi.fn(async () => ({ status: "dispatched" as const }));
    const phaseSucceeded = await runOwnerRetryTransientOutagePhase(await phaseInput(db, succeededWorld, {
      now: new Date(t0), dispatch: dispatchSucceeded,
    }));
    expect(phaseSucceeded).toBeNull();
    expect(dispatchSucceeded).not.toHaveBeenCalled();
    expect(await transientOutageCardMarkers(db, succeededWorld.companyId, succeededWorld.missionId)).toHaveLength(0);

    // 세대 2까지 발사 + 실패(t0-30분) + 더 새로운 취소 run(t0-10분) — 세대 3 발사 금지.
    const cancelledWorld = await seedPhaseWorld(db, "NewestCancelled", t0);
    for (let gen = 1; gen <= 2; gen++) {
      await seedGenerationMarker(db, cancelledWorld, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, cancelledWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedNonFailedRun(db, cancelledWorld, { status: "cancelled", createdAtMs: t0 - 10 * 60_000 });
    const dispatchCancelled = vi.fn(async () => ({ status: "dispatched" as const }));
    const phaseCancelled = await runOwnerRetryTransientOutagePhase(await phaseInput(db, cancelledWorld, {
      now: new Date(t0), dispatch: dispatchCancelled,
    }));
    expect(phaseCancelled).toBeNull();
    expect(dispatchCancelled).not.toHaveBeenCalled();
    const gen3 = await generationMarkers(db, cancelledWorld.companyId, cancelledWorld.baseKey);
    expect(gen3.filter((row) => row.idempotencyKey === `${cancelledWorld.baseKey}:gen3`)).toHaveLength(0);
  }, 30_000);

  // [lead reading 3] 발사가 계속 거부되는 세대는 매 틱 같은 키로 재발사되다가, 거부 횟수 bound 를
  //   넘기면 미션 카드를 올린다 — 영원히 침묵할 수 없다. bound 전에는 계속 재발사한다.
  it("raises the mission card once the refused-dispatch bound is hit, and keeps re-firing the same generation before it", async () => {
    const { runOwnerRetryTransientOutagePhase, OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const refused = vi.fn(async () => ({ status: "not_requested" as const, runId: null, reason: "wake_rejected" }));

    // bound 도달: gen1 이 이미 6번 거부됐다 — 재발사 대신 미션 카드.
    const boundWorld = await seedPhaseWorld(db, "RefusedBound", t0);
    await seedFailedRun(db, boundWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedGenerationMarker(db, boundWorld, 1, "not_requested", t0 - 40 * 60_000, { refusedAttempts: OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT });
    const phaseBound = await runOwnerRetryTransientOutagePhase(await phaseInput(db, boundWorld, {
      now: new Date(t0), dispatch: refused,
    }));
    expect(phaseBound).not.toBeNull();
    expect(phaseBound!.handled).toBe(true);
    expect(phaseBound!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    expect(refused).not.toHaveBeenCalled();
    expect(humanInputCards(await missionCards(db, boundWorld.companyId, boundWorld.missionId))).toHaveLength(1);
    expect(await transientOutageCardMarkers(db, boundWorld.companyId, boundWorld.missionId)).toHaveLength(1);

    // bound 미도달: gen1 이 5번 거부됐다 — 같은 세대 키로 재발사하고 카운터를 6 로 올린다(세대 소모 없음).
    const refireWorld = await seedPhaseWorld(db, "RefusedRefire", t0);
    await seedFailedRun(db, refireWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedGenerationMarker(db, refireWorld, 1, "not_requested", t0 - 40 * 60_000, { refusedAttempts: OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT - 1 });
    const phaseRefire = await runOwnerRetryTransientOutagePhase(await phaseInput(db, refireWorld, {
      now: new Date(t0), dispatch: refused,
    }));
    expect(phaseRefire).not.toBeNull();
    expect(phaseRefire!.handled).toBe(true);
    expect(phaseRefire!.findings.join("\n")).toContain("owner_transient_outage_generation_redispatched");
    expect(refused).toHaveBeenCalledTimes(1);
    expect(refused.mock.calls[0]![0]).toMatchObject({ idempotencyKey: `${refireWorld.baseKey}:gen1`, decisionCommentId: null });
    expect(humanInputCards(await missionCards(db, refireWorld.companyId, refireWorld.missionId))).toHaveLength(0);
    const [refireMarker] = await db.select({ payload: workflowTransitionEvents.payload })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, refireWorld.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${refireWorld.baseKey}:gen1`),
      ));
    expect((refireMarker!.payload as { refusedAttempts?: number }).refusedAttempts).toBe(OWNER_TRANSIENT_OUTAGE_REFUSED_DISPATCH_LIMIT);
    const gen2 = await generationMarkers(db, refireWorld.companyId, refireWorld.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${refireWorld.baseKey}:gen2`)).toHaveLength(0);
  }, 30_000);

  // [pending-wake 규약] 세대를 막는 wake 는 '아직 발사 전' 것뿐이다. 발사된(claimed) wake 나
  //   run 이 이미 종료한 queued wake 잔행는 재발사를 영원히 막으면 미션이 다시 침묵한다.
  it("waits while an unbound queued wake is pending, and proceeds past claimed or terminal-run wake remnants", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();

    // (a) queued·runId 없는 wake = 아직 발사 전 — 대기한다.
    const pendingWorld = await seedPhaseWorld(db, "WakePending", t0);
    await seedFailedRun(db, pendingWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedSourceWake(db, pendingWorld, { status: "queued", reason: "adapter_failed_retry", requestedAtMs: t0 - 25 * 60_000 });
    const dispatchPending = vi.fn(async () => ({ status: "dispatched" as const }));
    const phasePending = await runOwnerRetryTransientOutagePhase(await phaseInput(db, pendingWorld, {
      now: new Date(t0), dispatch: dispatchPending,
    }));
    expect(phasePending).toBeNull();
    expect(dispatchPending).not.toHaveBeenCalled();

    // (b) claimed wake 잔행(발사 소진) — 세대 재발사를 막지 않는다.
    const claimedWorld = await seedPhaseWorld(db, "WakeClaimed", t0);
    await seedFailedRun(db, claimedWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedSourceWake(db, claimedWorld, { status: "claimed", reason: "workflow_step_runnable", requestedAtMs: t0 - 25 * 60_000 });
    const dispatchClaimed = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const phaseClaimed = await runOwnerRetryTransientOutagePhase(await phaseInput(db, claimedWorld, {
      now: new Date(t0), dispatch: dispatchClaimed,
    }));
    expect(phaseClaimed!.handled).toBe(true);
    expect(dispatchClaimed).toHaveBeenCalledTimes(1);
    expect(phaseClaimed!.findings.join("\n")).toContain("owner_transient_outage_generation_dispatched");

    // (c) queued wake 이 이미 종료한 run 에 묶여 있다(정산 지연 잔행) — 재발사를 막지 않는다.
    const terminalWorld = await seedPhaseWorld(db, "WakeTerminal", t0);
    const terminalRunId = await seedFailedRun(db, terminalWorld, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedSourceWake(db, terminalWorld, { status: "queued", reason: "adapter_failed_retry", runId: terminalRunId, requestedAtMs: t0 - 25 * 60_000 });
    const dispatchTerminal = vi.fn(async () => ({ status: "dispatched" as const, runId: "run-1" }));
    const phaseTerminal = await runOwnerRetryTransientOutagePhase(await phaseInput(db, terminalWorld, {
      now: new Date(t0), dispatch: dispatchTerminal,
    }));
    expect(phaseTerminal!.handled).toBe(true);
    expect(dispatchTerminal).toHaveBeenCalledTimes(1);
    expect(phaseTerminal!.findings.join("\n")).toContain("owner_transient_outage_generation_dispatched");
  }, 30_000);

  // [rework 1 P2] workflow_already_dispatched 는 자기 세대 키의 wake 행 없이는 발사가 아니다 —
  //   같은 키로 재발사되고 거부 한도에 센다(세대를 소모하지 않는다).
  it("counts a workflow_already_dispatched generation without its own wake row as refused and re-fires the same key", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "AlreadyDispatched", t0);
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    await seedGenerationMarker(db, world, 1, "workflow_already_dispatched", t0 - 40 * 60_000);
    const dispatch = vi.fn(async () => ({ status: "workflow_already_dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.handled).toBe(true);
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_generation_redispatched");
    // 같은 세대 키로 재발사 — 세대 2 를 새로 소모하지 않는다.
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ idempotencyKey: `${world.baseKey}:gen1`, decisionCommentId: null });
    const gen2 = await generationMarkers(db, world.companyId, world.baseKey);
    expect(gen2.filter((row) => row.idempotencyKey === `${world.baseKey}:gen2`)).toHaveLength(0);
    // 거부 한도에 센다.
    const [marker] = await db.select({ payload: workflowTransitionEvents.payload })
      .from(workflowTransitionEvents)
      .where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.idempotencyKey, `${world.baseKey}:gen1`),
      ));
    expect((marker!.payload as { refusedAttempts?: number }).refusedAttempts).toBe(1);
  }, 30_000);

  // [rework 1 P1] 생산 경로(oversight 앵커, 실패 workflow_runs 행 없음 — live 에서 run 은 running 유지):
  //   옛 resolved+cancelled stale_native_run 카드가 있어도 bound 소진 시 정확히 1장의 새 pending 카드를
  //   연다(newFailureEvidence = 마지막 실패 run 이 종결 시각보다 나중). 반복 틱은 추가 카드를 만들지 않는다.
  it("reopens the bound card for a mission with older resolved and cancelled stale_native_run cards (production anchor path)", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Reopen", t0, { withOversight: true });
    await seedStaleNativeRunCard(db, world, { status: "resolved", claimedAtMs: t0 - 9 * 60 * 60_000, closedAtMs: t0 - 8.5 * 60 * 60_000 });
    await seedStaleNativeRunCard(db, world, { status: "cancelled", claimedAtMs: t0 - 8 * 60 * 60_000, closedAtMs: t0 - 7.5 * 60 * 60_000, claimGeneration: "old", withPostCancelOwnerTurn: true });
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(phase).not.toBeNull();
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    const pendingCards = async () => humanInputCards(await missionCards(db, world.companyId, world.missionId))
      .filter((card) => card.status === "pending");
    expect(await pendingCards()).toHaveLength(1);
    expect(dispatch).not.toHaveBeenCalled(); // bound 소진 — 세대 5 발사 없음
    // 반복 틱 — 미션 claim 마커가 이미 있으므로 카드가 늘지 않는다.
    const repeat = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0 + 60_000), dispatch,
    }));
    expect(repeat!.findings.join("\n")).toContain("owner_transient_outage_human_card_claim_held");
    expect(await pendingCards()).toHaveLength(1);
    // 새 카드는 종결 카드 뒤의 :after: 세대 claim 으로 열렸다.
    const claims = await db.select({ idempotencyKey: workflowTransitionEvents.idempotencyKey })
      .from(workflowTransitionEvents).where(and(
        eq(workflowTransitionEvents.companyId, world.companyId),
        eq(workflowTransitionEvents.missionId, world.missionId),
        eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation"),
      ));
    expect(claims.some((row) => row.idempotencyKey.includes(":after:"))).toBe(true);
  }, 30_000);

  // [rework 1 P1] 이 모듈의 카드에 사람이 답한 뒤, 별도 outage(새 실패 증거)가 bound 를 다시 쓰면
  //   같은 미션에서 새 카드가 한 장 다시 열린다(공유 claim 키가 재개약을 막지 않는다).
  it("raises one new card again when a later outage exhausts the bound after the transient-outage card was answered", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "Answered", t0, { withOversight: true });
    await seedStaleNativeRunCard(db, world, { status: "resolved", claimedAtMs: t0 - 9 * 60 * 60_000, closedAtMs: t0 - 8.5 * 60 * 60_000 });
    await seedStaleNativeRunCard(db, world, { status: "cancelled", claimedAtMs: t0 - 8 * 60 * 60_000, closedAtMs: t0 - 7.5 * 60 * 60_000, claimGeneration: "old", withPostCancelOwnerTurn: true });
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const first = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(first!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    const allCards = async () => humanInputCards(await missionCards(db, world.companyId, world.missionId));
    const firstCard = (await allCards()).find((card) => card.status === "pending");
    expect(firstCard).toBeDefined();
    await db.update(operatorDecisions)
      .set({ status: "resolved", resolvedAt: new Date(t0 + 5 * 60_000), resolvedByUserId: "test-resolver", result: { actionId: "retry-later", outcome: "approve", selectedOptionIds: ["retry-later"], comment: null }, updatedAt: new Date(t0 + 5 * 60_000) })
      .where(eq(operatorDecisions.id, firstCard!.id));
    // 별도 outage: 마지막 세대 dispatch(t0-5h)보다 나중의 새 실패(t2-30분).
    const t2 = t0 + 2 * 60 * 60_000;
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t2 - 30 * 60_000 });
    const second = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t2), dispatch,
    }));
    expect(second!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    const cards = await allCards();
    expect(cards.filter((card) => card.status === "pending")).toHaveLength(1);
    expect(cards.filter((card) => card.status !== "pending")).toHaveLength(3);
    expect(dispatch).not.toHaveBeenCalled(); // bound 는 owner action 단위라 세대 추가 발사 없다
  }, 30_000);

  // [rework 1 P1] 카드가 마지막 실패 이후에 종결됐다면 재개약 금지 — 같은 실패로 카드를 다시 열지 않는다.
  it("does not reopen a stale_native_run card that was closed after the last failure", async () => {
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "ClosedAfter", t0, { withOversight: true });
    // 마지막 실패(t0-30분) 이후 종결(t0-10분) — 이 실패는 새 카드의 근거가 아니다.
    await seedStaleNativeRunCard(db, world, { status: "resolved", claimedAtMs: t0 - 9 * 60 * 60_000, closedAtMs: t0 - 10 * 60_000 });
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_human_card_released");
    expect(phase!.findings.join("\n")).toContain("card-already-resolved");
    expect(humanInputCards(await missionCards(db, world.companyId, world.missionId)).filter((card) => card.status === "pending")).toHaveLength(0);
    // claim 이 회수됐다 — 다음 틱이 다시 시도할 수 있어야 한다.
    expect(await transientOutageCardMarkers(db, world.companyId, world.missionId)).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
  }, 30_000);

  // [rework 1 P1] bound 소진 카드가 pending 인 상태에서 백스톱을 호출해도 카드가 늘지 않는다 —
  //   공유 (oversight, stale_native_run, none) escalation claim 키가 이를 보장한다.
  it("the stale-native-run backstop called after the bound card adds no card (shared escalation key)", async () => {
    const { ensureStaleNativeRunBackstop } = await import("../services/missions/mission-stale-native-run-backstop.js");
    const { runOwnerRetryTransientOutagePhase } = await import("../services/missions/owner-retry-transient-outage.js") as TransientOutagePhaseModule;
    const t0 = beginScenario();
    const world = await seedPhaseWorld(db, "BackstopShared", t0, { withOversight: true });
    await seedStaleNativeRunCard(db, world, { status: "resolved", claimedAtMs: t0 - 9 * 60 * 60_000, closedAtMs: t0 - 8.5 * 60 * 60_000 });
    await seedStaleNativeRunCard(db, world, { status: "cancelled", claimedAtMs: t0 - 8 * 60 * 60_000, closedAtMs: t0 - 7.5 * 60 * 60_000, claimGeneration: "old", withPostCancelOwnerTurn: true });
    for (let gen = 1; gen <= 4; gen++) {
      await seedGenerationMarker(db, world, gen, "dispatched", t0 - (9 - gen) * 60 * 60_000);
    }
    await seedFailedRun(db, world, { errorText: plain429, errorCode: "provider_rate_limited", createdAtMs: t0 - 30 * 60_000 });
    const dispatch = vi.fn(async () => ({ status: "dispatched" as const }));
    const phase = await runOwnerRetryTransientOutagePhase(await phaseInput(db, world, {
      now: new Date(t0), dispatch,
    }));
    expect(phase!.findings.join("\n")).toContain("owner_transient_outage_human_card_ensured");
    const allCards = async () => humanInputCards(await missionCards(db, world.companyId, world.missionId));
    const before = await allCards();
    expect(before.filter((card) => card.status === "pending")).toHaveLength(1);
    // [pre-backstop gate] 실패 관측 이후의 owner turn(터미널 run)을 시드해 생산 게이트를 통과시킨다.
    await db.insert(heartbeatRuns).values({
      companyId: world.companyId, agentId: world.ownerAgentId, issueId: world.oversightIssueId!,
      status: "succeeded", exitCode: 0, startedAt: new Date(t0 - 15 * 60_000),
      createdAt: new Date(t0 - 15 * 60_000), finishedAt: new Date(t0 - 15 * 60_000), updatedAt: new Date(t0 - 15 * 60_000),
    });
    await ensureStaleNativeRunBackstop(db, {
      companyId: world.companyId, missionId: world.missionId, ownerAgentId: world.ownerAgentId,
      ownerActionIssue: { id: world.oversightIssueId!, status: "in_progress", title: "oversight", identifier: "OS" },
      runId: randomUUID(), runStatus: "running", staleAfterMinutes: 120,
      lastObservedAt: new Date(t0 - 10 * 60 * 60_000), now: new Date(t0),
      stepRows: [],
    });
    const cardsAfter = await allCards();
    expect(cardsAfter.filter((card) => card.status === "pending")).toHaveLength(1);
    expect(cardsAfter).toHaveLength(before.length); // 백스톱이 새 카드를 만들지 않는다
  }, 30_000);
});

// ─────────────── Part B: heartbeat + 감독 통합(bound 소진 → 카드, 무-reset 장애) ───────────────
// ─────── Part B: provider-outage-replay 드라이버 전체 경로(bound 소진 → 미션당 1장 카드) ───────
//
// [note 18:33·20:26 규약] 라이브 설정(note 17:51) + 라이브 회복 레인 전부(reaper 3종, 전역
//   resumeQueuedRuns, native reconciler, app.ts callbacks 감독)를 한 틱에 실행한다. 세대가 도는
//   동안(카드 전) 미션에 카드가 생기면 안 된다 — stale-run backstop 과 dead-target 경로 모두.
//   bound 소진 카드 이후 최소 4시간을 더 틱해도 미션당 사람 카드는 정확히 1장이다(backstop 카드와
//   합쳐서). 카드와 이벤트 행의 created 시각은 DB 시계이므로 alignLiveDbClockRows/alignNewFailedRuns
//   으로 fake 축에 맞춘다(note 18:33).

describe("owner retry transient outage bound (live driver, embedded PostgreSQL)", () => {
  it("an outage longer than the bound gives exactly one card per mission in total and no further run, with no card while the generations still run", async () => {
    const t0 = beginScenario();
    const outageEndMinute = 20 * 60; // 20시간 — 세대 1..4 가 모두 장애 중 실패한다.
    installOutageAdapter(executeSpy, db, { plainEndMs: t0 + outageEndMinute * 60_000 });
    const pair = await seedPair(db, NO_FALLBACK_CONFIG, "OutBound", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);
    const alignedFailed = new Set<string>();
    const tickAt = (minute: number) => liveTick(driver, pair.company, t0, minute, alignedFailed);
    const missionBaseKeys = async (missionId: string) => {
      const baseKeys = await missionUnblockBaseKeys(db, pair.company, missionId);
      expect(baseKeys.size).toBe(1);
      return [...baseKeys.values()][0]!;
    };

    // 1) 장애 중: base ladder → grace retry → 세대 1..4 → bound 소진. 카드가 나올 때까지 15분 tick
    //    (queued-stale 15분 문턱을 백오프 지연 ≥ 2분의 여유로 피한다 — 20분 tick 은 세대 사다리의
    //    queued run 을 promote/execution_stale_timeout 로 죽인다). 세대가 도는 동안 회사 전체에 카드가
    //    하나도 생기면 안 된다(세대 사이 최대 침묵 ≈ 23분 < backstop 30분 문턱).
    let cardMinute = 0;
    for (let minute = 15; minute <= outageEndMinute; minute += 15) {
      await tickAt(minute);
      if ((await companyCards(db, pair.company)).length > 0) {
        cardMinute = minute;
        break;
      }
      expect((await companyCards(db, pair.company)).length).toBe(0);
    }
    expect(cardMinute).toBeGreaterThan(0);
    expect(cardMinute).toBeLessThan(outageEndMinute);

    // 2) 미션당 정확히 1장의 pending 사람 카드 + 미션 claim 마커 1개 + owner action 당 세대 ≤ 4.
    //    두 미션은 같은 창에 카드를 올린다(잠깐의 틱 차이는 몇 틱 안에 수렴).
    for (let settle = 0; settle < 3; settle++) {
      const aCards = humanInputCards(await missionCards(db, pair.company, pair.a.missionId));
      const bCards = humanInputCards(await missionCards(db, pair.company, pair.b.missionId));
      if (aCards.length >= 1 && bCards.length >= 1) break;
      cardMinute += 15;
      await tickAt(cardMinute);
    }
    const genCountByMission = new Map<string, number>();
    for (const mission of [pair.a, pair.b]) {
      const cards = humanInputCards(await missionCards(db, pair.company, mission.missionId));
      expect(cards).toHaveLength(1);
      expect(cards[0]!.status).toBe("pending");
      // [plain words] 카드는 429 계속 거부·자동 재시도 횟수·나중에 재시도가 답임을 한국어로 말한다.
      const cardText = JSON.stringify(cards[0]!.definition);
      expect(cardText).toContain("429");
      expect(cardText).toContain("자동 재시도");
      expect(cardText).toContain("나중에");
      const markers = await transientOutageCardMarkers(db, pair.company, mission.missionId);
      expect(markers).toHaveLength(1);
      const baseKey = await missionBaseKeys(mission.missionId);
      const genCount = (await generationMarkers(db, pair.company, baseKey)).length;
      expect(genCount).toBeGreaterThanOrEqual(1);
      expect(genCount).toBeLessThanOrEqual(4);
      genCountByMission.set(mission.missionId, genCount);
      expect(driver.retryDispatchCount(mission.missionId)).toBe(1 + genCount); // grace 1회 + 세대
      expect(maxAttemptUsed(await runsForAgent(db, mission.workerAgentId)))
        .toBeLessThanOrEqual(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
      expect((await readIssue(db, mission.issueId)).status).toBe("blocked");
      expect((await readStep(db, mission.stepRunId)).status).toBe("failed");
    }

    // 3) bound 소진 이후 최소 4시간: backstop 카드를 포함해 미션당 카드는 그 1장뿐이고 worker run 은
    //    더 이상 만들어지지 않는다(자동 재시도는 owner action 당 bound 에서 끝난다).
    const runsAtCard = new Map([
      [pair.a.workerAgentId, new Set((await runsForAgent(db, pair.a.workerAgentId)).map((row) => row.id))],
      [pair.b.workerAgentId, new Set((await runsForAgent(db, pair.b.workerAgentId)).map((row) => row.id))],
    ] as Array<[string, Set<string>]>);
    for (let minute = cardMinute + 40; minute <= cardMinute + 4 * 60 + 40; minute += 40) {
      await tickAt(minute);
      for (const mission of [pair.a, pair.b]) {
        expect(humanInputCards(await missionCards(db, pair.company, mission.missionId))).toHaveLength(1);
        expect(await transientOutageCardMarkers(db, pair.company, mission.missionId)).toHaveLength(1);
        const baseKey = await missionBaseKeys(mission.missionId);
        expect((await generationMarkers(db, pair.company, baseKey)).length).toBeLessThanOrEqual(4);
        expect(driver.retryDispatchCount(mission.missionId)).toBe(1 + genCountByMission.get(mission.missionId));
      }
    }
    const finalCards = await companyCards(db, pair.company);
    expect(humanInputCards(finalCards)).toHaveLength(2);
    for (const card of finalCards) {
      expect(card.status).toBe("pending");
      expect(card.resolvedAt).toBeNull();
    }
    for (const [agentId, before] of runsAtCard) {
      const finalRuns = await runsForAgent(db, agentId);
      for (const row of finalRuns) expect(before.has(row.id)).toBe(true);
      expect(finalRuns.some((row) => row.status === "queued" || row.status === "claimed" || row.status === "running")).toBe(false);
    }
    expect(nowMs).toBeGreaterThanOrEqual(cardMinute + 4 * 60);
  }, 420_000);

  it("one mission with two independent blocked steps started hours apart still raises exactly one card", async () => {
    const t0 = beginScenario();
    const outageEndMinute = 22 * 60; // 22시간 — 두 step 의 bound 이 모두 장애 중 소진된다.
    installOutageAdapter(executeSpy, db, { plainEndMs: t0 + outageEndMinute * 60_000 });
    const company = await seedCompany(db, "TwoSteps");
    const mission = await seedMultiStepOutageMission(db, company, "TwoSteps", 2, NO_FALLBACK_CONFIG, t0);
    // [advisor] step A 즉시 시작, step B 는 2시간 뒤 진입 — 소진 시각이 어긋나도(버킷 구현이라면
    //   갈라졌을 조건) 카드는 미션당 1장이어야 한다. [owner lease 5분] invoke 의 claim 은 현재 시각으로
    //   이뤄지므로 executeRun 의 ack 이 다음 tick 의 시간 점프 뒤에 돌면 lease 만료로 run 이 running
    //   인 채로 멈춘다 — seedPair 과 같이 invoke 직후 정산한다.
    await invokeStepIssue(db, mission, 0);
    await waitCompanyRunsSettled(db, company);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);
    const alignedFailed = new Set<string>();
    const tickAt = (minute: number) => liveTick(driver, company, t0, minute, alignedFailed);
    const cardTotal = async () => humanInputCards(await missionCards(db, company, mission.missionId)).length;
    const markerTotal = async () => (await transientOutageCardMarkers(db, company, mission.missionId)).length;

    // 1) step A 사다리 소진 — grace 진입 전까지 카드 없음.
    for (let minute = 15; minute <= 105; minute += 15) {
      await tickAt(minute);
      expect(await cardTotal()).toBe(0);
    }
    expect(maxAttemptUsed(await runsForAgent(db, mission.workerAgentIds[0]!)))
      .toBeGreaterThanOrEqual(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);

    // 2) step B 진입(2시간 오프셋). 이후 두 step 이 같은 tick 루프에서 각자 grace·세대를 진행한다.
    //    run 이 살아 있는 동안 15분 간격(queued-stale 15분 문턱 회피), 없으면 40분 점프.
    at(t0 + 120 * 60_000);
    await invokeStepIssue(db, mission, 1);
    await waitCompanyRunsSettled(db, company);
    const anyLiveWorkerRuns = async () => {
      for (const agentId of mission.workerAgentIds) {
        const live = (await runsForAgent(db, agentId)).some((row) =>
          row.status === "queued" || row.status === "claimed" || row.status === "running");
        if (live) return true;
      }
      return false;
    };
    let cardMinute = 0;
    for (let minute = 135; minute <= outageEndMinute;) {
      const busy = await anyLiveWorkerRuns();
      await tickAt(minute);
      if ((await markerTotal()) > 0) {
        cardMinute = minute;
        break;
      }
      expect(await cardTotal()).toBe(0);
      expect(await markerTotal()).toBe(0);
      minute += busy ? 15 : 40;
    }
    expect(cardMinute).toBeGreaterThan(0);
    expect(cardMinute).toBeLessThan(outageEndMinute);

    // 3) 카드는 미션당 1장, 미션 claim 마커도 1개 — 늦게 소진되는 step B 는 미션 claim 이 막는다.
    expect(await cardTotal()).toBe(1);
    expect(await markerTotal()).toBe(1);
    const baseKeys = await missionUnblockBaseKeys(db, company, mission.missionId);
    expect(baseKeys.size).toBe(2);

    // 4) 두 step 의 bound 이 모두 소진될 때까지 틱을 이어간다(둘 다 소진된 뒤에야 '카드 이후 추가
    //    run 없음' 이 성립한다). run 이 살아 있는 동안 15분 간격, 없으면 40분 점프. 세대는
    //    owner action 당 bound ≤ 4 를 지킨다.
    for (let minute = cardMinute + 15; minute <= outageEndMinute;) {
      const busy = await anyLiveWorkerRuns();
      await tickAt(minute);
      expect(await cardTotal()).toBe(1);
      expect(await markerTotal()).toBe(1);
      for (const baseKey of baseKeys.values()) {
        expect((await generationMarkers(db, company, baseKey)).length).toBeLessThanOrEqual(4);
      }
      minute += busy ? 15 : 40;
    }
    const genCounts = await Promise.all([...baseKeys.values()].map(
      (baseKey) => generationMarkers(db, company, baseKey),
    ));
    for (const rows of genCounts) {
      expect(rows.length).toBeLessThanOrEqual(4);
    }
    // 카드를 올린 owner action 은 세대를 소진했다(세대 ≥ 1). 다른 owner action 은 엔진 wake 잔행 등
    //   이유로 0일 수 있다 — 계약은 미션당 카드 1장과 세대 상한이지 두 step 의 소진이 아니다.
    expect(Math.max(...genCounts.map((rows) => rows.length))).toBeGreaterThanOrEqual(1);

    // 5) 두 bound 모두 소진 + 장애 종료: 카드 1장 유지, worker run 추가 없음(backstop 카드 포함 1장).
    const runsAtSettled: Array<[string, Set<string>]> = [];
    for (const agentId of mission.workerAgentIds) {
      runsAtSettled.push([agentId, new Set((await runsForAgent(db, agentId)).map((row) => row.id))]);
    }
    for (let minute = outageEndMinute + 40; minute <= outageEndMinute + 4 * 60; minute += 40) {
      await tickAt(minute);
      expect(await cardTotal()).toBe(1);
      expect(await markerTotal()).toBe(1);
    }
    for (const [agentId, before] of runsAtSettled) {
      for (const row of await runsForAgent(db, agentId)) expect(before.has(row.id)).toBe(true);
    }
    expect(await cardTotal()).toBe(1);
  }, 600_000);
});
