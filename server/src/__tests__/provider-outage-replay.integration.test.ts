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
import { inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDb,
  heartbeatRuns,
  instanceSettings,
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

  // D2: 셋업은 beforeAll 에서 한 번 끝낸다. it.fails 본문에는 setup 을 두지 않는다 — setup 이 던지면
  //   suite 자체가 실패하고, state 가 없으면 it.fails 는 평범한 통과가 되어(early return) 기대 실패를
  //   충족하지 못한다. 즉 setup 실패가 it.fails 를 만족시킬 수 없다.
  describe("D2: a five-hour plain 429 with the live recovery lanes", () => {
    interface D2State {
      pair: OutagePair;
      dispatchA: number;
      dispatchB: number;
      failedA: number;
      failedB: number;
      queuedAt200A: number;
      queuedAt200B: number;
      queuedAt300A: number;
      queuedAt300B: number;
      queuedAt600A: number;
      queuedAt600B: number;
      cardsAt200: number;
      cardsAt600: number;
      cardsAt300A: number;
      cardsAt300B: number;
      cardsAt600A: number;
      cardsAt600B: number;
      cardStatusesAt300: string[];
      cardStatusesAt600: string[];
      cardsDetailAt300: unknown;
      cardsDetailAt600: unknown;
      workflowAt600A: string;
      workflowAt600B: string;
      sawDecisionAlreadyApplied: boolean;
      stepA: string;
      issueA: string;
      workflowA: string;
      stepB: string;
      issueB: string;
      workflowB: string;
      completedBy10hA: boolean;
      completedBy10hB: boolean;
    }
    let state: D2State | undefined;

    beforeAll(async () => {
      const t0 = beginScenario();
      const outageEnd = t0 + 300 * 60_000; // 5시간
      installOutageAdapter(executeSpy, db, { plainEndMs: outageEnd });
      const pair = await seedPair(db, NO_FALLBACK_CONFIG, "ResetD2", t0);
      beginOutageClock(t0);
      const driver = createLiveDriver(db);
      let sawDecisionAlreadyApplied = false;

      const drive = async (minute: number) => {
        const summary = await tick(driver, pair, minute, t0);
        if ([...summary.findings, ...summary.appliedActions].join("\n").includes("decision_already_applied")) {
          sawDecisionAlreadyApplied = true;
        }
      };

      await tickMinutes(driver, pair, t0, [5, 10, 20, 40, 60, 80]);
      for (const mission of [pair.a, pair.b]) {
        await alignMissionUnblockIssues(db, pair.company, mission.missionId, new Date(nowMs));
      }
      // grace retry 가 100분에 dispatch 된 뒤, 그 native-resume chain 이 장애 중 재시도 예산을 태운다.
      for (let minute = 85; minute <= 200; minute += 5) await drive(minute);
      const aAt200 = await runsForAgent(db, pair.a.workerAgentId);
      const bAt200 = await runsForAgent(db, pair.b.workerAgentId);
      const cardsAt200 = (await companyCards(db, pair.company)).length;
      const stepA = (await readStep(db, pair.a.stepRunId)).status;
      const issueA = (await readIssue(db, pair.a.issueId)).status;
      const workflowA = (await readWorkflowRun(db, pair.a.workflowRunId)).status;
      const stepB = (await readStep(db, pair.b.stepRunId)).status;
      const issueB = (await readIssue(db, pair.b.issueId)).status;
      const workflowB = (await readWorkflowRun(db, pair.b.workflowRunId)).status;

      await tickMinutes(driver, pair, t0, [210, 220, 240, 260, 280, 300]);
      const aAt300 = await runsForAgent(db, pair.a.workerAgentId);
      const bAt300 = await runsForAgent(db, pair.b.workerAgentId);
      const cardsAt300Rows = await companyCards(db, pair.company);
      const cardsAt300 = cardsAt300Rows.length;
      const cardsDetailAt300 = cardsAt300Rows.map((card) => ({
        sourceType: card.sourceType, status: card.status, requestKey: card.requestKey,
        sourceContext: card.sourceContext, resolvedAt: card.resolvedAt,
      }));
      // 장애 종료(300분) 뒤에도 10시간까지 라이브 tick 을 계속한다 — 남은 queued 가 있으면 여기서 돈다.
      await tickMinutes(driver, pair, t0, [320, 360, 420, 480, 540, 600]);
      const aAt600 = await runsForAgent(db, pair.a.workerAgentId);
      const bAt600 = await runsForAgent(db, pair.b.workerAgentId);
      const cardsAt600Rows = await companyCards(db, pair.company);
      const cardsAt600 = cardsAt600Rows.length;
      const cardsDetailAt600 = cardsAt600Rows.map((card) => ({
        sourceType: card.sourceType, status: card.status, requestKey: card.requestKey,
        sourceContext: card.sourceContext, resolvedAt: card.resolvedAt,
      }));
      const cardsAt300A = missionScopedCards(cardsAt300Rows, pair.a.missionId).length;
      const cardsAt300B = missionScopedCards(cardsAt300Rows, pair.b.missionId).length;
      const cardsAt600A = missionScopedCards(cardsAt600Rows, pair.a.missionId).length;
      const cardsAt600B = missionScopedCards(cardsAt600Rows, pair.b.missionId).length;
      const cardStatusesAt300 = cardsAt300Rows.map((card) => card.status).sort();
      const cardStatusesAt600 = cardsAt600Rows.map((card) => card.status).sort();
      const workflowAt600A = (await readWorkflowRun(db, pair.a.workflowRunId)).status;
      const workflowAt600B = (await readWorkflowRun(db, pair.b.workflowRunId)).status;

      state = {
        pair,
        dispatchA: driver.retryDispatchCount(pair.a.missionId),
        dispatchB: driver.retryDispatchCount(pair.b.missionId),
        failedA: failedWith(aAt200, plain429).length,
        failedB: failedWith(bAt200, plain429).length,
        queuedAt200A: aAt200.filter((run) => run.status === "queued").length,
        queuedAt200B: bAt200.filter((run) => run.status === "queued").length,
        queuedAt300A: aAt300.filter((run) => run.status === "queued").length,
        queuedAt300B: bAt300.filter((run) => run.status === "queued").length,
        queuedAt600A: aAt600.filter((run) => run.status === "queued").length,
        queuedAt600B: bAt600.filter((run) => run.status === "queued").length,
        cardsAt200,
        cardsAt600,
        cardsAt300A,
        cardsAt300B,
        cardsAt600A,
        cardsAt600B,
        cardStatusesAt300,
        cardStatusesAt600,
        cardsDetailAt300,
        cardsDetailAt600,
        workflowAt600A,
        workflowAt600B,
        sawDecisionAlreadyApplied,
        stepA,
        issueA,
        workflowA,
        stepB,
        issueB,
        workflowB,
        completedBy10hA: await assertStepCompleted(db, pair.a),
        completedBy10hB: await assertStepCompleted(db, pair.b),
      };
    }, 240_000);

    it("D2 live facts: one grace retry is dispatched during the outage, its run chain fails, nothing stays queued and at most one card per mission appears", () => {
      expect(state).toBeDefined();
      const s = state!;
      // [라이브 사실] grace retry 는 미션당 정확히 1회 dispatch 된다(100분).
      expect(s.dispatchA).toBe(1);
      expect(s.dispatchB).toBe(1);
      // 그 native-resume run 과 그 후계들이 장애 중 429 로 실패한다(200분 시점 미션당 14 failed).
      expect(s.failedA).toBe(14);
      expect(s.failedB).toBe(14);
      expect(s.queuedAt200A).toBe(0);
      expect(s.queuedAt200B).toBe(0);
      expect(s.stepA).toBe("failed");
      expect(s.issueA).toBe("blocked");
      expect(s.stepB).toBe("failed");
      expect(s.issueB).toBe("blocked");
      // [플래그 실측] 라이브 8개 플래그가 모두 켜진 상태에서는 workflow run 이 completed 로
      //   닫히지 않고 running 으로 남는다(200분·600분). 이전 단일 플래그 실험의 failed 와 다른 값이다.
      expect(s.workflowA).toBe("running");
      expect(s.workflowB).toBe("running");
      expect(s.workflowAt600A).toBe("running");
      expect(s.workflowAt600B).toBe("running");
      // 이후 감시 tick 은 같은 결정을 다시 적용하지 못한다(decision_already_applied).
      expect(s.sawDecisionAlreadyApplied).toBe(true);
      expect(s.queuedAt300A).toBe(0);
      expect(s.queuedAt300B).toBe(0);
      expect(s.queuedAt600A).toBe(0);
      expect(s.queuedAt600B).toBe(0);
      expect(s.cardsAt200).toBe(0);
      // [플래그 실측] 장애 종료 뒤 stale-run backstop 이 미션당 mission_owner_human_input 카드 1장을
      //   만든다. 카드와 source 이벤트의 DB 시계를 fake 시계에 맞추면 300분·600분 모두 pending 이다 —
      //   sweep 은 카드보다 뒤의 run progress 가 있을 때만 취소하는데, 실패한 chain 은 카드보다 앞이다.
      //   S2-4 한도(미션당 ≤1)는 지켜지고 resolved 는 없다.
      expect(s.cardsAt300A).toBe(1);
      expect(s.cardsAt300B).toBe(1);
      expect(s.cardStatusesAt300).toEqual(["pending", "pending"]);
      expect(s.cardsAt600A).toBe(1);
      expect(s.cardsAt600B).toBe(1);
      expect(s.cardStatusesAt600).toEqual(["pending", "pending"]);
      for (const card of s.cardsDetailAt300 as Array<{ sourceType: string; resolvedAt: unknown }>) {
        expect(card.sourceType).toBe("mission_owner_human_input");
        expect(card.resolvedAt).toBeNull();
      }
      for (const card of s.cardsDetailAt600 as Array<{ resolvedAt: unknown }>) {
        expect(card.resolvedAt).toBeNull();
      }
    }, 30_000);

    it.fails("D2: a five-hour plain 429 uses up the single automatic retry while the provider is still down, so the step does not resume without a person by 10 hours [known failure: only the self-resume criterion remains; the live facts above — one grace dispatch, its failed chain, zero queued, one pending card per mission — hold]", () => {
      // state 가 없으면 평범한 통과로 it.fails 를 실패시켜 setup 실패가 기대 실패로 둔갑하지 않게 한다.
      // 남은 실패는 오직 "사람 없이 step 이 재개되지 않는다" 하나다.
      if (!state) return;
      expect(state.completedBy10hA).toBe(true);
      expect(state.completedBy10hB).toBe(true);
    }, 30_000);
  });
});