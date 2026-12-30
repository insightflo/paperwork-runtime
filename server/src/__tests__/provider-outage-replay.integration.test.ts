// server/src/__tests__/provider-outage-replay.integration.test.ts
//
// [S2-4 provider-outage-replay] 2026-12-21 장애 재현 — 미션당 카드 ≤1, 회사×provider outage 카드 ≤1,
//   장애 종료 후 사람 없이 원래 step 의 queued 재시도/native-resume 계보로 업무 재개.
//
// [rework 2] 모든 시나리오가 helpers/provider-outage-replay-driver.ts 의 같은 라이브 드라이버를 쓴다.
//   5분 fake tick 마다 reaper 3종 + 전역 resumeQueuedRuns + native reconciler + app.ts callbacks 의
//   owner supervision 을 전부 실행한다. 시나리오 전용 레인은 없다. poll 수를 줄였을 뿐 레인은 줄이지 않았다.
//   인스턴스 설정은 2026-12-26 17:51 라이브 값과 동일하게 켠다/끈다(아래 LIVE_EXPERIMENTAL_SETTINGS).
//
//   성공 스텁은 exit 0 만 돌려주지 않고 실제 에이전트처럼 run 자신의 신원으로 workflow/artifacts·
//   workflow/complete 뒤의 서비스를 호출한다(artifact 등록 → step 완료 → run 종료). step/issue 행을
//   직접 쓰지 않는다. 재개는 원래 step 의 queued 재시도 계보 또는 native-resume 계보만 인정한다.
//   현재 A–D 시나리오는 카드를 0 장 만든다 — 각 시나리오가 그 사실을 명시적으로 단언한다.
//   D2 는 라이브 플래그 전부에서 장애 종료 뒤 dead-target escalation 카드가 미션당 1장 생기는 것도
//   실측대로 단언한다(300분·600분 pending, S2-4 한도 ≤1 유지).
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import {
  BACKUP,
  NO_FALLBACK_CONFIG,
  PRIMARY,
  PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS,
  WITH_BACKUP_CONFIG,
  alignMissionUnblockIssues,
  assertCardLimits,
  assertNativeResumeLineage,
  assertNoResolvedCards,
  assertOutageHappened,
  assertStepCompleted,
  companyCards,
  createLiveDriver,
  globalProviderPacingTracker,
  globalUsageLimitGate,
  installOutageAdapter,
  maxAttemptUsed,
  plain429,
  pollWithAction,
  readIssue,
  readStep,
  readWorkflowRun,
  resetText,
  runsForAgent,
  seedPair,
  missionScopedCards,
  type HeartbeatRunRow,
  type LiveDriver,
  type OutagePair,
} from "./helpers/provider-outage-replay-driver.js";
import { alignNewFailedRunTimestamps } from "./helpers/owner-retry-transient-outage-live-helpers.js";
import {
  startTempDatabase,
  type EmbeddedPostgresInstance,
} from "./helpers/heartbeat-budget-database-fixture.js";

const executeSpy = vi.fn();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;
const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

// 2026-12-26 17:51 라이브 인스턴스 설정. 켜진 것/꺼진 것을 모두 명시한다.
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

function beginScenario(): number {
  nowMs = Date.now();
  return nowMs;
}

function beginOutageClock(startAtMs: number): void {
  vi.useFakeTimers({ toFake: ["Date"], now: startAtMs });
  nowMs = startAtMs;
}

function at(ms: number): number {
  nowMs = ms;
  vi.setSystemTime(new Date(ms));
  return ms;
}

async function tick(driver: LiveDriver, pair: OutagePair, minute: number, t0: number) {
  at(t0 + minute * 60_000);
  return driver.tick(pair.company, new Date(nowMs));
}

async function tickMinutes(driver: LiveDriver, pair: OutagePair, t0: number, minutes: number[]) {
  for (const minute of minutes) await tick(driver, pair, minute, t0);
}

async function recoverWithLiveTicks(
  driver: LiveDriver,
  pair: OutagePair,
  t0: number,
  minutes: number[],
): Promise<boolean> {
  for (const minute of minutes) {
    await tick(driver, pair, minute, t0);
    if ((await assertStepCompleted(db, pair.a)) && (await assertStepCompleted(db, pair.b))) return true;
  }
  return (await assertStepCompleted(db, pair.a)) && (await assertStepCompleted(db, pair.b));
}

/** [s2-5 baseKey 실체 조회] unblock owner action issue id 는 감독이 mint 한 것이라 미리 알 수 없다. */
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

async function generationMarkerRows(db: Db, companyId: string, baseKey: string) {
  return db.select({
    idempotencyKey: workflowTransitionEvents.idempotencyKey, toStatus: workflowTransitionEvents.toStatus,
  }).from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, companyId),
    sql`${workflowTransitionEvents.idempotencyKey} like ${`${baseKey}:gen%`}`,
  ));
}

function queuedRetryIds(runs: HeartbeatRunRow[]): string[] {
  return runs.filter((run) => run.status === "queued").map((run) => run.id);
}

function succeededRuns(runs: HeartbeatRunRow[]): HeartbeatRunRow[] {
  return runs.filter((run) => run.status === "succeeded");
}

function failedWith(runs: HeartbeatRunRow[], text: string): HeartbeatRunRow[] {
  return runs.filter((run) => run.status === "failed" && (run.error ?? "").includes(text));
}

async function assertMidOutage(
  pair: OutagePair,
  errorText: string,
  expectedFailedRuns?: number,
): Promise<{ aRuns: HeartbeatRunRow[]; bRuns: HeartbeatRunRow[] }> {
  const aRuns = await runsForAgent(db, pair.a.workerAgentId);
  const bRuns = await runsForAgent(db, pair.b.workerAgentId);
  assertOutageHappened(aRuns, errorText);
  assertOutageHappened(bRuns, errorText);
  if (expectedFailedRuns !== undefined) {
    expect(failedWith(aRuns, errorText)).toHaveLength(expectedFailedRuns);
    expect(failedWith(bRuns, errorText)).toHaveLength(expectedFailedRuns);
  }
  for (const mission of [pair.a, pair.b]) {
    expect((await readStep(db, mission.stepRunId)).status).toBe("running");
    expect((await readIssue(db, mission.issueId)).status).toBe("in_progress");
  }
  return { aRuns, bRuns };
}

beforeAll(async () => {
  const started = await startTempDatabase();
  db = createDb(started.connectionString);
  instance = started.instance;
  dataDir = started.dataDir;
  process.env.PAPERCLIP_HOME = path.join(dataDir, "paperclip-home");
  process.env.PAPERCLIP_INSTANCE_ID = "provider-outage-replay-test";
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

describe("provider outage replay: cards per mission and self-resume (embedded PostgreSQL)", () => {
  it("A: a 5-hour 429 with reset text keeps cards ≤1 per mission and resumes both steps without a person", async () => {
    const t0 = beginScenario();
    const reset = t0 + 5 * 60 * 60_000;
    installOutageAdapter(executeSpy, db, {
      schedule: [{ provider: PRIMARY.provider, usableFromMs: reset, resetAtMs: reset }],
    });
    const pair = await seedPair(db, NO_FALLBACK_CONFIG, "ResetA", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);

    await tickMinutes(driver, pair, t0, [30, 60, 120, 180, 240, 280]);
    at(t0 + 281 * 60_000);
    const { aRuns, bRuns } = await assertMidOutage(pair, resetText(reset));
    const aQueuedMidIds = queuedRetryIds(aRuns);
    const bQueuedMidIds = queuedRetryIds(bRuns);
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY, nowMs).unavailable).toBe(true);
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY, nowMs)).not.toBeNull();
    for (const runs of [aRuns, bRuns]) {
      expect(runs.find((run) => run.status === "queued")?.contextSnapshot?.providerBackoff).toBeTruthy();
      expect(maxAttemptUsed(runs)).toBeLessThan(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
    }
    const cardsMid = await companyCards(db, pair.company);
    expect(cardsMid).toHaveLength(0); // [현재 상태 명시] 이 장애 시나리오는 카드를 만들지 않는다.
    assertCardLimits(cardsMid, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsMid);

    // 회복: 단일 프로브 규칙 때문에 5분 tick 을 반복한다. 완료는 엔진 고정 시각이 아니라 창으로 본다.
    const recovered = await recoverWithLiveTicks(driver, pair, t0, [305, 310, 315]);
    expect(recovered).toBe(true);
    expect(await assertStepCompleted(db, pair.a)).toBe(true);
    expect(await assertStepCompleted(db, pair.b)).toBe(true);

    const aFinal = succeededRuns(await runsForAgent(db, pair.a.workerAgentId));
    const bFinal = succeededRuns(await runsForAgent(db, pair.b.workerAgentId));
    expect(aFinal).toHaveLength(1);
    expect(bFinal).toHaveLength(1);
    assertNativeResumeLineage(aFinal[0]!, pair.aOriginalRunId);
    assertNativeResumeLineage(bFinal[0]!, pair.bOriginalRunId);
    // 재개 run 은 장애 중 살아 있던 바로 그 queued 재시도다(테스트가 새로 만든 run 이 아니다).
    expect(aQueuedMidIds).toContain(aFinal[0]!.id);
    expect(bQueuedMidIds).toContain(bFinal[0]!.id);
    expect(maxAttemptUsed(await runsForAgent(db, pair.a.workerAgentId))).toBeLessThan(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
    expect(maxAttemptUsed(await runsForAgent(db, pair.b.workerAgentId))).toBeLessThan(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);

    const cardsFinal = await companyCards(db, pair.company);
    expect(cardsFinal).toHaveLength(0);
    assertCardLimits(cardsFinal, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsFinal);
  }, 120_000);

  it("B: live queued-stale reaping retires the backup-lineage retry, then the grace retry completes both steps on the primary before the backup returns", async () => {
    const t0 = beginScenario();
    const reset = t0 + 5 * 60 * 60_000;
    const backupReset = t0 + 6 * 60 * 60_000;
    installOutageAdapter(executeSpy, db, {
      schedule: [
        { provider: PRIMARY.provider, usableFromMs: reset, resetAtMs: reset },
        { provider: BACKUP.provider, usableFromMs: backupReset, resetAtMs: backupReset },
      ],
    });
    const pair = await seedPair(db, WITH_BACKUP_CONFIG, "ResetB", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);

    await tickMinutes(driver, pair, t0, [30, 60, 120, 240]);
    at(t0 + 241 * 60_000);
    const { aRuns, bRuns } = await assertMidOutage(pair, resetText(reset));
    expect(failedWith(bRuns, resetText(backupReset)).length).toBeGreaterThanOrEqual(1);
    const aQueuedMidIds = queuedRetryIds(aRuns);
    const bQueuedMidIds = queuedRetryIds(bRuns);
    const backupTarget = { ...PRIMARY, provider: BACKUP.provider, model: BACKUP.model };
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY, nowMs).unavailable).toBe(true);
    expect(globalUsageLimitGate.isProviderUnavailable(backupTarget, nowMs).unavailable).toBe(true);
    for (const runs of [aRuns, bRuns]) {
      expect(maxAttemptUsed(runs)).toBeLessThan(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
    }
    const cardsMid = await companyCards(db, pair.company);
    expect(cardsMid).toHaveLength(0);
    assertCardLimits(cardsMid, [pair.a, pair.b], 2);
    assertNoResolvedCards(cardsMid);

    // 1차 리셋 직후 5분 tick: 백업 계보 queued retry 는 primary-target run 으로 평가되고 blocked_primary
    //   대기 예외가 사라지면서 stale_queued 로 종결된다(이슈는 blocked). 엔진 고정 시각이 아니므로 창으로 본다.
    let staleQueuedAtMinute: number | null = null;
    let graceRetryAtMinute: number | null = null;
    let completedAtMinute: number | null = null;
    let sawGraceDefault = false;
    let sawDispatched = false;
    let cardsAtStale: Awaited<ReturnType<typeof companyCards>> = [];
    for (const minute of [305, 310, 315, 325, 330, 335]) {
      const summary = await tick(driver, pair, minute, t0);
      const aNow = await runsForAgent(db, pair.a.workerAgentId);
      const bNow = await runsForAgent(db, pair.b.workerAgentId);
      const aMidRows = aNow.filter((run) => aQueuedMidIds.includes(run.id));
      const bMidRows = bNow.filter((run) => bQueuedMidIds.includes(run.id));
      if (staleQueuedAtMinute === null && aMidRows.length > 0 && bMidRows.length > 0
        && [...aMidRows, ...bMidRows].every((run) => run.status === "failed" && run.errorCode === "stale_queued")) {
        staleQueuedAtMinute = minute;
        cardsAtStale = await companyCards(db, pair.company);
        for (const mission of [pair.a, pair.b]) {
          expect((await readIssue(db, mission.issueId)).status).toBe("blocked");
          await alignMissionUnblockIssues(db, pair.company, mission.missionId, new Date(nowMs));
        }
      }
      const joined = [...summary.findings, ...summary.appliedActions].join("\n");
      if (joined.includes("owner_action_grace_default_retry")) {
        sawGraceDefault = true;
        graceRetryAtMinute ??= minute;
      }
      if (driver.retryDispatchCount(pair.a.missionId) > 0 || driver.retryDispatchCount(pair.b.missionId) > 0) {
        sawDispatched = true;
      }
      if ((await assertStepCompleted(db, pair.a)) && (await assertStepCompleted(db, pair.b))) {
        completedAtMinute = minute;
        break;
      }
    }
    expect(staleQueuedAtMinute).not.toBeNull();
    expect(staleQueuedAtMinute!).toBeGreaterThanOrEqual(305);
    expect(staleQueuedAtMinute!).toBeLessThanOrEqual(315);
    // 20분 grace 는 unblock 생성 tick 기준 — 1차 리셋+20~45분 창.
    expect(graceRetryAtMinute).not.toBeNull();
    expect(graceRetryAtMinute!).toBeGreaterThanOrEqual(320);
    expect(graceRetryAtMinute!).toBeLessThanOrEqual(345);
    expect(sawGraceDefault).toBe(true);
    expect(sawDispatched).toBe(true);
    expect(driver.retryDispatchCount(pair.a.missionId)).toBe(1);
    expect(driver.retryDispatchCount(pair.b.missionId)).toBe(1);
    expect(completedAtMinute).not.toBeNull();
    expect(completedAtMinute!).toBeLessThan(360); // 백업 리셋 전
    expect(await assertStepCompleted(db, pair.a)).toBe(true);
    expect(await assertStepCompleted(db, pair.b)).toBe(true);
    expect(nowMs).toBeLessThan(backupReset);
    expect(cardsAtStale).toHaveLength(0);
    assertCardLimits(cardsAtStale, [pair.a, pair.b], 2);
    assertNoResolvedCards(cardsAtStale);

    const aFinal = succeededRuns(await runsForAgent(db, pair.a.workerAgentId));
    const bFinal = succeededRuns(await runsForAgent(db, pair.b.workerAgentId));
    expect(aFinal).toHaveLength(1);
    expect(bFinal).toHaveLength(1);
    for (const [run, originalRunId, midIds] of [
      [aFinal[0]!, pair.aOriginalRunId, aQueuedMidIds],
      [bFinal[0]!, pair.bOriginalRunId, bQueuedMidIds],
    ] as Array<[HeartbeatRunRow, string, string[]]>) {
      assertNativeResumeLineage(run, originalRunId);
      expect((run.contextSnapshot as Record<string, unknown>).wakeReason).toBe("workflow_step_runnable");
      expect(run.retryOfRunId).toBeNull();
      expect(midIds).not.toContain(run.id); // stale_queued 된 백업 계보가 아니라 새 native-resume run 이다.
      expect(run.startedAt).not.toBeNull();
      expect(run.startedAt!.getTime()).toBeLessThan(backupReset);
    }

    const cardsFinal = await companyCards(db, pair.company);
    expect(cardsFinal).toHaveLength(0);
    assertCardLimits(cardsFinal, [pair.a, pair.b], 2);
    assertNoResolvedCards(cardsFinal);
  }, 150_000);

  it("C: clearing the in-memory outage state mid-outage (server restart) re-fails both missions once, still keeps ≤1 card per mission and resumes", async () => {
    const t0 = beginScenario();
    const reset = t0 + 5 * 60 * 60_000;
    installOutageAdapter(executeSpy, db, {
      schedule: [{ provider: PRIMARY.provider, usableFromMs: reset, resetAtMs: reset }],
    });
    const pair = await seedPair(db, NO_FALLBACK_CONFIG, "ResetC", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);

    at(t0 + 10 * 60_000);
    globalUsageLimitGate.clear();
    globalProviderPacingTracker.clear();
    // 전역 resumeQueuedRuns 는 두 미션을 동시에 admit 한다 — 재시작 뒤 두 미션이 모두 한 번 더 실패한다.
    await tickMinutes(driver, pair, t0, [15, 20, 25, 60, 120, 240]);

    at(t0 + 241 * 60_000);
    const { aRuns, bRuns } = await assertMidOutage(pair, resetText(reset), 2);
    const aQueuedMidIds = queuedRetryIds(aRuns);
    const bQueuedMidIds = queuedRetryIds(bRuns);
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY, nowMs).unavailable).toBe(true);
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY, nowMs)).not.toBeNull();
    for (const runs of [aRuns, bRuns]) {
      expect(maxAttemptUsed(runs)).toBe(2); // 재시작 1사이클 = 재시도 1회 추가 소진(6회 예산은 남는다).
    }
    const cardsMid = await companyCards(db, pair.company);
    expect(cardsMid).toHaveLength(0);
    assertCardLimits(cardsMid, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsMid);

    const recovered = await recoverWithLiveTicks(driver, pair, t0, [305, 310, 315]);
    expect(recovered).toBe(true);
    const aFinal = succeededRuns(await runsForAgent(db, pair.a.workerAgentId));
    const bFinal = succeededRuns(await runsForAgent(db, pair.b.workerAgentId));
    expect(aFinal).toHaveLength(1);
    expect(bFinal).toHaveLength(1);
    assertNativeResumeLineage(aFinal[0]!, pair.aOriginalRunId);
    assertNativeResumeLineage(bFinal[0]!, pair.bOriginalRunId);
    expect(aQueuedMidIds).toContain(aFinal[0]!.id);
    expect(bQueuedMidIds).toContain(bFinal[0]!.id);

    const cardsFinal = await companyCards(db, pair.company);
    expect(cardsFinal).toHaveLength(0);
    assertCardLimits(cardsFinal, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsFinal);
  }, 150_000);

  it("D: a plain 429 longer than the retry schedule burns the budget, then supervision's own retry finishes the step with no person", async () => {
    const t0 = beginScenario();
    const outageEnd = t0 + 90 * 60_000;
    installOutageAdapter(executeSpy, db, { plainEndMs: outageEnd });
    const pair = await seedPair(db, NO_FALLBACK_CONFIG, "ResetD", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);

    // 백오프 스케줄(2m/5m/10m/20m/20m/20m)이 도래하는 5분 tick 들 — 6회 예산 소진.
    await tickMinutes(driver, pair, t0, [5, 10, 20, 40, 60, 80]);
    for (const mission of [pair.a, pair.b]) {
      await alignMissionUnblockIssues(db, pair.company, mission.missionId, new Date(nowMs));
    }
    at(t0 + 85 * 60_000);
    const aRuns = await runsForAgent(db, pair.a.workerAgentId);
    const bRuns = await runsForAgent(db, pair.b.workerAgentId);
    for (const runs of [aRuns, bRuns]) {
      expect(failedWith(runs, plain429).length).toBeGreaterThanOrEqual(1);
      expect(maxAttemptUsed(runs)).toBeGreaterThanOrEqual(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
    }
    expect(globalUsageLimitGate.isProviderUnavailable(PRIMARY, nowMs).unavailable).toBe(false);
    expect(globalProviderPacingTracker.getQuotaCircuit(PRIMARY, nowMs)).toBeNull();
    for (const mission of [pair.a, pair.b]) {
      expect((await readStep(db, mission.stepRunId)).status).toBe("failed");
      expect((await readIssue(db, mission.issueId)).status).toBe("blocked");
    }
    const cardsMid = await companyCards(db, pair.company);
    expect(cardsMid).toHaveLength(0);
    assertCardLimits(cardsMid, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsMid);

    // 장애 종료(90분) 후 grace 20분 — 감시의 자체 retry_source_issue 기본값이 native resume 을 깨운다.
    let sawGraceDefault = false;
    let recovered = false;
    for (const minute of [95, 105, 110, 115]) {
      const summary = await tick(driver, pair, minute, t0);
      if (summary.findings.join("\n").includes("owner_action_grace_default_retry")) sawGraceDefault = true;
      if ((await assertStepCompleted(db, pair.a)) && (await assertStepCompleted(db, pair.b))) {
        recovered = true;
        break;
      }
    }
    expect(sawGraceDefault).toBe(true);
    expect(recovered).toBe(true);
    expect(driver.retryDispatchCount(pair.a.missionId)).toBe(1);
    expect(driver.retryDispatchCount(pair.b.missionId)).toBe(1);
    const aFinal = succeededRuns(await runsForAgent(db, pair.a.workerAgentId));
    const bFinal = succeededRuns(await runsForAgent(db, pair.b.workerAgentId));
    expect(aFinal).toHaveLength(1);
    expect(bFinal).toHaveLength(1);
    expect((aFinal[0]!.contextSnapshot as Record<string, unknown>).wakeReason).toBe("workflow_step_runnable");
    expect((bFinal[0]!.contextSnapshot as Record<string, unknown>).wakeReason).toBe("workflow_step_runnable");

    const cardsFinal = await companyCards(db, pair.company);
    expect(cardsFinal).toHaveLength(0);
    assertCardLimits(cardsFinal, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsFinal);
  }, 150_000);


  // D2: [s2-5 이후 평범 테스트] 5시간 무-reset 429 는 grace auto retry 1회를 소진시키지만, 이제
  //   bounded transient-outage 세대가 장애을 다리로 건너며 다음 세대의 첫 시도가 리셋 뒤 성공한다.
  //   두 step 모두 사람 없이 완료되고, 세대가 도는 동안 카드는 만들어지지 않는다. 실패 run 의
  //   DB-clock createdAt 을 fake 축에 정렬해야 모듈의 증거 창이 드라이버 도메인에서도 작동한다.
  it("D2: a five-hour plain 429 outlasts the single automatic retry, and the bounded transient-outage generations bridge the rest so both steps finish without a person and with no card", async () => {
    const t0 = beginScenario();
    const outageEnd = t0 + 300 * 60_000; // 5시간
    installOutageAdapter(executeSpy, db, { plainEndMs: outageEnd });
    const pair = await seedPair(db, NO_FALLBACK_CONFIG, "ResetD2", t0);
    beginOutageClock(t0);
    const driver = createLiveDriver(db);
    const alignedFailedRunIds = new Set<string>();
    let sawGraceDefault = false;
    let sawGenerationDispatch = false;
    let sawDecisionAlreadyApplied = false;

    const tickAt = async (minute: number) => {
      const summary = await tick(driver, pair, minute, t0);
      await alignNewFailedRunTimestamps(db, pair.company, alignedFailedRunIds);
      const joined = [...summary.findings, ...summary.appliedActions].join("\n");
      if (joined.includes("owner_action_grace_default_retry")) sawGraceDefault = true;
      if (joined.includes("owner_transient_outage_generation_dispatched")) sawGenerationDispatch = true;
      if (joined.includes("decision_already_applied")) sawDecisionAlreadyApplied = true;
      return summary;
    };

    // 백오프 스케줄(2m/5m/10m/20m/20m/20m)이 도래하는 5분 tick 들 — 6회 예산 소진.
    for (const minute of [5, 10, 20, 40, 60, 80]) await tickAt(minute);
    for (const mission of [pair.a, pair.b]) {
      await alignMissionUnblockIssues(db, pair.company, mission.missionId, new Date(nowMs));
    }
    at(t0 + 85 * 60_000);
    for (const mission of [pair.a, pair.b]) {
      expect((await readStep(db, mission.stepRunId)).status).toBe("failed");
      expect((await readIssue(db, mission.issueId)).status).toBe("blocked");
    }

    // grace retry 가 장애 중 dispatch 되고 그 체인이 실패한 뒤, 세대가 20분 게이트마다 재발사된다.
    //   5분 tick 으로 340분까지 — 장애 종료(300분) 뒤의 세대 첫 시도가 성공해 미션이 완결된다.
    let completedMinute = 0;
    let cardsMid = 0;
    for (let minute = 85; minute <= 340 && completedMinute === 0; minute += 5) {
      await tickAt(minute);
      if (minute === 200 || minute === 300) {
        cardsMid = (await companyCards(db, pair.company)).length;
        expect(cardsMid).toBe(0); // 세대가 도는 동안 카드 없음(카드 전 단언).
      }
      if ((await assertStepCompleted(db, pair.a)) && (await assertStepCompleted(db, pair.b))) {
        completedMinute = minute;
      }
    }
    expect(completedMinute).toBeGreaterThan(0);
    expect(completedMinute).toBeLessThanOrEqual(340); // 장애 종료 뒤 한 세대 안에 완결.
    expect(sawGraceDefault).toBe(true);
    expect(sawGenerationDispatch).toBe(true);
    expect(sawDecisionAlreadyApplied).toBe(true); // 세대 사이의 20분 게이트 틱은 이미 기록된 결정을 다시 적용하지 않는다.

    const aRuns = await runsForAgent(db, pair.a.workerAgentId);
    const bRuns = await runsForAgent(db, pair.b.workerAgentId);
    for (const runs of [aRuns, bRuns]) {
      expect(failedWith(runs, plain429).length).toBeGreaterThanOrEqual(1);
      expect(maxAttemptUsed(runs)).toBeGreaterThanOrEqual(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);
    }

    // 세대는 bound 안에서만 발사된다(그레이스 1회 + 세대 ≤ 4). 완결 이후 추가 발사는 없다.
    for (const [mission, runs] of [[pair.a, aRuns], [pair.b, bRuns]] as const) {
      const baseKeys = await missionUnblockBaseKeys(db, pair.company, mission.missionId);
      expect(baseKeys.size).toBe(1);
      const genCount = (await generationMarkerRows(db, pair.company, [...baseKeys.values()][0]!)).length;
      expect(genCount).toBeGreaterThanOrEqual(1);
      expect(genCount).toBeLessThanOrEqual(4);
      expect(driver.retryDispatchCount(mission.missionId)).toBe(1 + genCount);
      expect(await assertStepCompleted(db, mission)).toBe(true);
    }

    const cardsFinal = await companyCards(db, pair.company);
    expect(cardsFinal).toHaveLength(0);
    assertCardLimits(cardsFinal, [pair.a, pair.b], 1);
    assertNoResolvedCards(cardsFinal);
  }, 300_000);
});
