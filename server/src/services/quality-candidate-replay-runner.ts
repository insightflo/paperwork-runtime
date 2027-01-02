// server/src/services/quality-candidate-replay-runner.ts
//
// [purpose] evaluator candidate replay의 큐 처리 러너. companyId 범위의 status='queued'
//   인 evaluator_candidate_runs 을 CAS claim(단일 원자 UPDATE) 하여 한 번에 정해진 수만
//   실행하고, 각 anchor case 를 주입된 executor 로 재생해 computeReplayComparison 의
//   실측 판정을 만들고, 지속은 qualityService(db).runCandidateReplay 에 위임한다.
//   fail-closed: anchor case 없음·candidate version 없음·executor 예외·외부 오류는
//   절대 run 을 'passed' 로 만들지 않으며 run 이 'running' 에 갇히지 않게 한다.
// [경계] 이 모듈은 판정 계산(computeReplayComparison)과 지속·가드(runCandidateReplay +
//   guardQualityWrite)을 재사용만 한다. 스키마·라우트·UI 는 건드리지 않는다.

import { and, asc, desc, eq } from "drizzle-orm";
import {
  evaluatorAnchorCases,
  evaluatorCandidateRuns,
  evaluatorVersions,
  type Db,
} from "@paperwork/db";
import {
  computeReplayComparison,
  type ReplayCaseInput,
} from "./quality-replay-comparison.js";
import { qualityService } from "./quality.js";

export type CandidateReplayExecutor = (input: {
  companyId: string;
  evaluatorType: string;
  anchorCase: typeof evaluatorAnchorCases.$inferSelect;
  baselineVersion: typeof evaluatorVersions.$inferSelect | null;
  candidateVersion: typeof evaluatorVersions.$inferSelect;
}) => Promise<{
  expectedVerdict: string;
  baselineVerdict: string | null;
  candidateVerdict: string | null;
  candidateError?: string | null;
}>;

export type CandidateReplayRecordPayload = {
  regressions: number;
  metrics: { totalCases: number; passedCases: number; failedCases: number };
  resultSummary: string;
};

export type CandidateReplayRecorder = (
  companyId: string,
  runId: string,
  payload: CandidateReplayRecordPayload,
) => Promise<unknown>;

export type CandidateReplayRunOutcome = {
  runId: string;
  status: "passed" | "failed";
  reason?: string;
};

export type ProcessQueuedCandidateReplaysResult = {
  claimed: number;
  processed: number;
  passed: number;
  failed: number;
  skippedRace: number;
  outcomes: CandidateReplayRunOutcome[];
};

const MAX_BATCH_LIMIT = 10;

// [목적] limit 를 [1, 10] 정수로 고정(기본 1). NaN·소수·0·음수·과대값 모두 안전하게 수렴.
function clampLimit(raw: number | undefined): number {
  const truncated = Math.trunc(Number(raw ?? 1));
  if (!Number.isFinite(truncated)) return 1;
  return Math.min(MAX_BATCH_LIMIT, Math.max(1, truncated));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) return err.message;
  return String(err);
}

// [목적] fail-closed 종결 기록. 'running' 인 행만 갱신해 recordReplay 가 이미 남긴
//   종단 상태('passed'/'failed')를 덮어쓰지 않는다.
async function markRunFailedClosed(
  db: Db,
  companyId: string,
  runId: string,
  reason: string,
): Promise<void> {
  await db
    .update(evaluatorCandidateRuns)
    .set({
      status: "failed",
      resultSummary: `Replay failed closed: ${reason}`,
      replayResult: { evaluatedAt: new Date().toISOString(), passed: false, reason },
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(evaluatorCandidateRuns.id, runId),
        eq(evaluatorCandidateRuns.companyId, companyId),
        eq(evaluatorCandidateRuns.status, "running"),
      ),
    );
}

export async function processQueuedCandidateReplays(
  db: Db,
  input: {
    companyId: string;
    limit?: number;
    executeCase: CandidateReplayExecutor;
    recordReplay?: CandidateReplayRecorder;
  },
): Promise<ProcessQueuedCandidateReplaysResult> {
  const companyId = input.companyId;
  const limit = clampLimit(input.limit);
  const recordReplay: CandidateReplayRecorder =
    input.recordReplay ?? ((cid, runId, payload) => qualityService(db).runCandidateReplay(cid, runId, payload));

  const summary: ProcessQueuedCandidateReplaysResult = {
    claimed: 0,
    processed: 0,
    passed: 0,
    failed: 0,
    skippedRace: 0,
    outcomes: [],
  };

  const queuedRuns = await db
    .select()
    .from(evaluatorCandidateRuns)
    .where(
      and(
        eq(evaluatorCandidateRuns.companyId, companyId),
        eq(evaluatorCandidateRuns.status, "queued"),
      ),
    )
    .orderBy(asc(evaluatorCandidateRuns.createdAt), asc(evaluatorCandidateRuns.id))
    .limit(limit);

  for (const queuedRun of queuedRuns) {
    // CAS claim: status='queued' 조건을 건 단일 원자 UPDATE. 0행이면 다른 워커가 이미
    // 가져간 것이므로 조용히 건너뛴다(이 run 은 이 요약에 실패로 세지 않는다).
    const claimed = await db
      .update(evaluatorCandidateRuns)
      .set({ status: "running", updatedAt: new Date() })
      .where(
        and(
          eq(evaluatorCandidateRuns.id, queuedRun.id),
          eq(evaluatorCandidateRuns.companyId, companyId),
          eq(evaluatorCandidateRuns.status, "queued"),
        ),
      )
      .returning();
    if (claimed.length === 0) {
      summary.skippedRace += 1;
      continue;
    }
    summary.claimed += 1;
    const run = claimed[0];

    try {
      const [candidateVersion] = await db
        .select()
        .from(evaluatorVersions)
        .where(
          and(
            eq(evaluatorVersions.id, run.evaluatorVersionId),
            eq(evaluatorVersions.companyId, companyId),
          ),
        )
        .limit(1);

      if (!candidateVersion) {
        const reason = "candidate evaluator version not found for this company";
        await markRunFailedClosed(db, companyId, run.id, reason);
        summary.failed += 1;
        summary.outcomes.push({ runId: run.id, status: "failed", reason });
        continue;
      }

      const [baselineVersion] = await db
        .select()
        .from(evaluatorVersions)
        .where(
          and(
            eq(evaluatorVersions.companyId, companyId),
            eq(evaluatorVersions.evaluatorType, candidateVersion.evaluatorType),
            eq(evaluatorVersions.status, "production"),
          ),
        )
        .orderBy(desc(evaluatorVersions.createdAt), desc(evaluatorVersions.id))
        .limit(1);

      const anchorCases = await db
        .select()
        .from(evaluatorAnchorCases)
        .where(eq(evaluatorAnchorCases.companyId, companyId))
        .orderBy(asc(evaluatorAnchorCases.createdAt), asc(evaluatorAnchorCases.id));

      if (anchorCases.length === 0) {
        const reason = "no anchor cases to replay";
        await markRunFailedClosed(db, companyId, run.id, reason);
        summary.failed += 1;
        summary.outcomes.push({ runId: run.id, status: "failed", reason });
        continue;
      }

      const caseInputs: ReplayCaseInput[] = [];
      for (const anchorCase of anchorCases) {
        try {
          const executed = await input.executeCase({
            companyId,
            evaluatorType: candidateVersion.evaluatorType,
            anchorCase,
            baselineVersion: baselineVersion ?? null,
            candidateVersion,
          });
          caseInputs.push({
            caseId: anchorCase.id,
            expectedVerdict: executed.expectedVerdict,
            baselineVerdict: executed.baselineVerdict,
            candidateVerdict: executed.candidateVerdict,
            candidateError: executed.candidateError ?? null,
          });
        } catch (err) {
          // fail-closed: executor 예외는 candidate 실패로 기록된다(결코 통과로 세지 않는다).
          caseInputs.push({
            caseId: anchorCase.id,
            expectedVerdict: anchorCase.verdict,
            baselineVerdict: null,
            candidateVerdict: null,
            candidateError: errorMessage(err),
          });
        }
      }

      const comparison = computeReplayComparison(caseInputs);

      // 지속·가드는 runCandidateReplay(guardQualityWrite 포함)에 단일 소스로 위임.
      await recordReplay(companyId, run.id, {
        regressions: comparison.regressions,
        metrics: comparison.metrics,
        resultSummary: comparison.resultSummary,
      });

      if (comparison.passed) {
        summary.passed += 1;
        summary.outcomes.push({ runId: run.id, status: "passed" });
      } else {
        summary.failed += 1;
        summary.outcomes.push({ runId: run.id, status: "failed", reason: comparison.resultSummary });
      }
    } catch (err) {
      // 외부 오류(guardQualityWrite 거부·DB 오류 등): run 이 'running' 에 남지 않게
      // 종결 짓는다(이미 종단 상태면 덮어쓰지 않는다)고 요약에 실패로 기록한다.
      const reason = errorMessage(err);
      try {
        await markRunFailedClosed(db, companyId, run.id, reason);
      } catch {
        // 종결 시도 자체가 실패하면 원본 처리 실패를 가리지 않는다(요약에는 남는다).
      }
      summary.failed += 1;
      summary.outcomes.push({ runId: run.id, status: "failed", reason });
    }
  }

  summary.processed = summary.passed + summary.failed;
  return summary;
}
