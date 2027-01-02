// server/src/__tests__/quality-candidate-replay-runner.test.ts
//
// [purpose] quality-candidate-replay-runner 의 임베디드 PostgreSQL 통합 검증.
//   - 전체 anchor 통과 → runCandidateReplay 위임·정확한 metrics·'passed'
//   - anchor 실행 예외 → fail-closed('failed', failedCases 1)
//   - anchor 없음 / candidate version 없음 → fail-closed(queued·running 에 안 남음)
//   - 동시 CAS 경합 → 정확히 1 워커만 claim·처리(패자 skippedRace 1)
//   - limit 클램핑([1, 10])
// [패턴] quality-routes.test.ts 의 startEmbeddedPostgresTestDatabase/createDb/시딩 패턴과
//   kb-nodes-certified-concurrency 의 행 FOR UPDATE 차단 + pg_stat_activity 폴링 패턴을 따른다.

import { randomUUID } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  evaluatorAnchorCases,
  evaluatorCandidateRuns,
  evaluatorVersions,
  missionQualityVerdicts,
  qualityReviewItems,
  type Db,
} from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  processQueuedCandidateReplays,
  type CandidateReplayExecutor,
} from "../services/quality-candidate-replay-runner.js";
import { qualityService } from "../services/quality.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres candidate replay runner tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function prefix(id: string, marker: string) {
  return `${marker}${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

// pg_stat_activity 등 Raw 쿼리 결과의 형태 방어적 파싱(drizzle/postgres-js).
function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const wrapped = (result as { rows?: unknown }).rows;
  return Array.isArray(wrapped) ? (wrapped as Array<Record<string, unknown>>) : [];
}

describeEmbeddedPostgres("quality candidate replay runner", () => {
  let db!: Db;
  let lockDb!: Db;
  let observerDb!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-candidate-replay-");
    db = createDb(tempDb.connectionString);
    lockDb = createDb(tempDb.connectionString);
    observerDb = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(evaluatorCandidateRuns);
    await db.delete(evaluatorVersions);
    await db.delete(evaluatorAnchorCases);
    await db.delete(missionQualityVerdicts);
    await db.delete(qualityReviewItems);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await lockDb.$client.end({ timeout: 5 });
    await observerDb.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedCompany(marker: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `${marker} Company`,
      issuePrefix: prefix(companyId, marker),
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAnchorCase(companyId: string, verdict: string, title: string) {
    const reviewItemId = randomUUID();
    await db.insert(qualityReviewItems).values({
      id: reviewItemId,
      companyId,
      title,
      status: "awaiting_review",
      targetType: "work_product",
      targetId: reviewItemId,
      triggerSource: "user_feedback",
      triggerMetadata: {},
      priority: "high",
    });
    const [verdictRow] = await db
      .insert(missionQualityVerdicts)
      .values({
        companyId,
        reviewItemId,
        targetType: "work_product",
        verdict,
        decidedByUserId: "replay-runner-test",
      })
      .returning();
    const [anchor] = await db
      .insert(evaluatorAnchorCases)
      .values({
        companyId,
        sourceVerdictId: verdictRow.id,
        reviewItemId,
        title,
        verdict,
        status: "candidate",
      })
      .returning();
    return anchor;
  }

  async function seedVersion(companyId: string, status = "candidate") {
    const [version] = await db
      .insert(evaluatorVersions)
      .values({
        companyId,
        name: `version-${randomUUID().slice(0, 8)}`,
        evaluatorType: "quality_gate",
        status,
        coverageSummary: {},
      })
      .returning();
    return version;
  }

  async function seedQueuedRun(companyId: string, evaluatorVersionId: string, createdAt = new Date()) {
    const [run] = await db
      .insert(evaluatorCandidateRuns)
      .values({
        companyId,
        evaluatorVersionId,
        status: "queued",
        replayInput: {},
        replayResult: {},
        createdAt,
      })
      .returning();
    return run;
  }

  function echoExecutor(): CandidateReplayExecutor {
    return async ({ anchorCase }) => ({
      expectedVerdict: anchorCase.verdict,
      baselineVerdict: anchorCase.verdict,
      candidateVerdict: anchorCase.verdict,
      candidateError: null,
    });
  }

  it("passes a fully matching replay through runCandidateReplay with exact measured metrics", async () => {
    const companyId = await seedCompany("RP");
    await seedAnchorCase(companyId, "pass", "Anchor A");
    await seedAnchorCase(companyId, "needs_evidence", "Anchor B");
    const version = await seedVersion(companyId);
    const run = await seedQueuedRun(companyId, version.id);

    const recordCalls: Array<{ runId: string; regressions: number; metrics: unknown }> = [];
    const result = await processQueuedCandidateReplays(db, {
      companyId,
      executeCase: echoExecutor(),
      recordReplay: (cid, runId, payload) => {
        recordCalls.push({ runId, regressions: payload.regressions, metrics: payload.metrics });
        return qualityService(db).runCandidateReplay(cid, runId, payload);
      },
    });

    expect(result).toMatchObject({ claimed: 1, processed: 1, passed: 1, failed: 0, skippedRace: 0 });
    expect(result.outcomes).toEqual([{ runId: run.id, status: "passed" }]);
    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0]).toMatchObject({ runId: run.id, regressions: 0 });
    expect(recordCalls[0].metrics).toEqual({ totalCases: 2, passedCases: 2, failedCases: 0 });

    const [row] = await db.select().from(evaluatorCandidateRuns).where(eq(evaluatorCandidateRuns.id, run.id));
    expect(row.status).toBe("passed");
    expect(row.replayResult).toMatchObject({
      regressions: 0,
      passed: true,
      metrics: { totalCases: 2, passedCases: 2, failedCases: 0 },
    });
    expect(row.resultSummary).toBe("Replay comparison: 2/2 passed, 0 failed, 0 regressions.");
  });

  it("fails closed when an anchor case executor throws (candidate_error, never passed)", async () => {
    const companyId = await seedCompany("RT");
    await seedAnchorCase(companyId, "pass", "Ok anchor");
    const throwingAnchor = await seedAnchorCase(companyId, "fail", "Throwing anchor");
    const version = await seedVersion(companyId);
    const run = await seedQueuedRun(companyId, version.id);

    const executor: CandidateReplayExecutor = async ({ anchorCase }) => {
      if (anchorCase.id === throwingAnchor.id) throw new Error("executor exploded");
      return {
        expectedVerdict: anchorCase.verdict,
        baselineVerdict: anchorCase.verdict,
        candidateVerdict: anchorCase.verdict,
        candidateError: null,
      };
    };

    const result = await processQueuedCandidateReplays(db, { companyId, executeCase: executor });

    expect(result).toMatchObject({ claimed: 1, processed: 1, passed: 0, failed: 1, skippedRace: 0 });
    expect(result.outcomes).toEqual([
      { runId: run.id, status: "failed", reason: expect.stringContaining("1/2 passed") },
    ]);

    const [row] = await db.select().from(evaluatorCandidateRuns).where(eq(evaluatorCandidateRuns.id, run.id));
    expect(row.status).toBe("failed");
    expect(row.replayResult).toMatchObject({
      regressions: 0,
      passed: false,
      metrics: { totalCases: 2, passedCases: 1, failedCases: 1 },
    });
  });

  it("fails closed with zero anchor cases and never leaves the run queued or running", async () => {
    const companyId = await seedCompany("RZ");
    const version = await seedVersion(companyId);
    const run = await seedQueuedRun(companyId, version.id);

    const result = await processQueuedCandidateReplays(db, { companyId, executeCase: echoExecutor() });

    expect(result).toMatchObject({ claimed: 1, processed: 1, passed: 0, failed: 1, skippedRace: 0 });
    expect(result.outcomes).toEqual([
      { runId: run.id, status: "failed", reason: expect.stringContaining("anchor") },
    ]);

    const [row] = await db.select().from(evaluatorCandidateRuns).where(eq(evaluatorCandidateRuns.id, run.id));
    expect(row.status).toBe("failed");
    expect(["queued", "running"]).not.toContain(row.status);
    expect(row.resultSummary).toContain("Replay failed closed");
    expect(row.replayResult).toMatchObject({ passed: false });
    expect(String((row.replayResult as Record<string, unknown>).reason)).toContain("anchor");
  });

  it("fails closed when the candidate version is missing for the run's company", async () => {
    const companyA = await seedCompany("RA");
    const companyB = await seedCompany("RB");
    // FK 는 만족하되 companyId 범위 밖의 버전: 러너는 company 스코프 조회로 fail-closed.
    const foreignVersion = await seedVersion(companyB);
    const run = await seedQueuedRun(companyA, foreignVersion.id);

    const result = await processQueuedCandidateReplays(db, { companyId: companyA, executeCase: echoExecutor() });

    expect(result).toMatchObject({ claimed: 1, processed: 1, passed: 0, failed: 1, skippedRace: 0 });
    expect(result.outcomes).toEqual([
      { runId: run.id, status: "failed", reason: expect.stringContaining("candidate evaluator version not found") },
    ]);

    const [row] = await db.select().from(evaluatorCandidateRuns).where(eq(evaluatorCandidateRuns.id, run.id));
    expect(row.status).toBe("failed");
    expect(["queued", "running"]).not.toContain(row.status);
    expect(row.resultSummary).toContain("Replay failed closed");
  });

  it("resolves concurrent CAS claims so exactly one worker processes the single queued run", async () => {
    const companyId = await seedCompany("RC");
    await seedAnchorCase(companyId, "pass", "Race anchor");
    const version = await seedVersion(companyId);
    const run = await seedQueuedRun(companyId, version.id);

    // 행 FOR UPDATE 로 선점해 status 는 그대로 'queued' 로 둔다. 두 워커의 CAS UPDATE 가
    // 모두 이 잠금에 차단되도록 해 동시 claim 순서를 결정적으로 만든다.
    let releaseLock!: () => void;
    const gate = new Promise<void>((done) => {
      releaseLock = done;
    });
    let lockTx!: Promise<void>;
    const blockerPid = await new Promise<number>((resolve, reject) => {
      lockTx = lockDb.transaction(async (tx) => {
        const pidRows: unknown = await tx.execute(sql`SELECT pg_backend_pid()::int AS pid`);
        const pid = Number(rowsOf(pidRows)[0]?.pid);
        await tx.execute(sql`SELECT id FROM evaluator_candidate_runs WHERE id = ${run.id} FOR UPDATE`);
        resolve(pid);
        await gate;
      });
      lockTx.catch(reject);
    });

    // 승자: queued 행을 선택한 뒤 CAS UPDATE 가 블로커 잠금에 걸린다.
    const winner = processQueuedCandidateReplays(db, { companyId, executeCase: echoExecutor() });
    winner.catch(() => {});
    await waitForBlockedClaims(observerDb, blockerPid, 1);

    // 패자: 여전히 'queued' 로 보이는 같은 행을 선택하고 CAS UPDATE 가 대기열에 쌓인다.
    const loser = processQueuedCandidateReplays(db, { companyId, executeCase: echoExecutor() });
    loser.catch(() => {});

    try {
      await waitForBlockedClaims(observerDb, blockerPid, 2);
      releaseLock();

      const [winnerResult, loserResult] = await Promise.all([winner, loser]);

      expect(winnerResult).toMatchObject({ claimed: 1, processed: 1, passed: 1, failed: 0, skippedRace: 0 });
      expect(loserResult).toMatchObject({ claimed: 0, processed: 0, passed: 0, failed: 0, skippedRace: 1 });
      expect(loserResult.outcomes).toEqual([]);
      expect(winnerResult.processed + loserResult.processed).toBe(1);
      expect(winnerResult.claimed + loserResult.claimed).toBe(1);

      const [row] = await db.select().from(evaluatorCandidateRuns).where(eq(evaluatorCandidateRuns.id, run.id));
      expect(row.status).toBe("passed");
    } finally {
      releaseLock();
      await Promise.allSettled([lockTx, winner, loser]);
    }
  });

  it("clamps limit into [1, 10] and leaves later queued runs untouched", async () => {
    const companyId = await seedCompany("RL");
    await seedAnchorCase(companyId, "pass", "Clamp anchor");
    const version = await seedVersion(companyId);
    const base = Date.now();
    const first = await seedQueuedRun(companyId, version.id, new Date(base - 2000));
    const second = await seedQueuedRun(companyId, version.id, new Date(base));

    // limit 1 → 가장 오래된 1개만 처리, 나머지 1개는 'queued' 유지.
    const limited = await processQueuedCandidateReplays(db, {
      companyId,
      limit: 1,
      executeCase: echoExecutor(),
    });
    expect(limited).toMatchObject({ claimed: 1, processed: 1, passed: 1, failed: 0, skippedRace: 0 });
    expect(limited.outcomes).toEqual([{ runId: first.id, status: "passed" }]);

    const statusesAfterFirst = await statusesByRunId(companyId);
    expect(statusesAfterFirst.get(first.id)).toBe("passed");
    expect(statusesAfterFirst.get(second.id)).toBe("queued");

    // 과대 limit(99) → 상한 10 클램프: 대기 11개 중 오래된 10개가 처리되고 1개가 남는다.
    const extra: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      extra.push((await seedQueuedRun(companyId, version.id, new Date(base + 1000 + i * 1000))).id);
    }
    const overflow = await processQueuedCandidateReplays(db, {
      companyId,
      limit: 99,
      executeCase: echoExecutor(),
    });
    expect(overflow.claimed).toBe(10);
    expect(overflow.processed).toBe(10);
    const statusesAfterOverflow = await statusesByRunId(companyId);
    expect(statusesAfterOverflow.get(second.id)).toBe("passed");
    const stillQueued = [...statusesAfterOverflow.entries()].filter(([, status]) => status === "queued");
    expect(stillQueued).toHaveLength(1);
    expect(stillQueued.map(([id]) => id)).toEqual([extra[extra.length - 1]]);

    // limit 0 → 하한 1 클램프: 마지막 1개만 처리된다.
    const floor = await processQueuedCandidateReplays(db, {
      companyId,
      limit: 0,
      executeCase: echoExecutor(),
    });
    expect(floor.claimed).toBe(1);
    expect(floor.outcomes.map((outcome) => outcome.runId)).toEqual([extra[extra.length - 1]]);
    const finalQueued = [...(await statusesByRunId(companyId))].filter(([, status]) => status === "queued");
    expect(finalQueued).toHaveLength(0);
  });

  async function statusesByRunId(companyId: string) {
    const rows = await db
      .select({ id: evaluatorCandidateRuns.id, status: evaluatorCandidateRuns.status })
      .from(evaluatorCandidateRuns)
      .where(eq(evaluatorCandidateRuns.companyId, companyId))
      .orderBy(asc(evaluatorCandidateRuns.createdAt), asc(evaluatorCandidateRuns.id));
    return new Map(rows.map((row) => [row.id, row.status] as const));
  }
});

// 잠금 대기 중인 evaluator_candidate_runs CAS UPDATE 개수가 expectedCount 에 도달할 때까지
// 폴링한다(kb-nodes-certified-concurrency 패턴). 두 번째 대기자는 최초 블로커 pid 가
// 아니라 선행 claim 워커 pid 를 blocked_by 로 보고하는 tuple lock 대기로 나타나므로,
// 블로커 pid 조건이 아니라 'Lock 대기 중인 update ... evaluator_candidate_runs' 문을 센다.
async function waitForBlockedClaims(
  observerDb: Db,
  blockerPid: number,
  expectedCount: number,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows: unknown = await observerDb.execute(sql`
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND wait_event_type = 'Lock'
        AND state = 'active'
        AND query ILIKE 'update%'
        AND query ILIKE '%evaluator_candidate_runs%'
    `);
    const count = Number(rowsOf(rows)[0]?.count ?? 0);
    if (count >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${expectedCount} blocked candidate run claims (blocker pid=${blockerPid})`);
}
