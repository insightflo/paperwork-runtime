import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agentWikiEntries,
  issueComments,
  issueWorkProducts,
  issues,
} from "@paperwork/db";
import {
  executeSpy,
  successfulAdapterResult,
  seedPlainIssue,
  seedProducerIssue,
  seedSecondaryAgent,
  settleWikiRecording,
  startWikiLessonFixture,
  waitForIssueStatus,
  waitForRunTerminal,
  waitForWikiEntries,
  waitForWikiEntryFrequency,
  wikiSpy,
  type WikiLessonFixture,
} from "./helpers/heartbeat-wiki-lesson-fixture.js";

const MISSING_REGISTRATION_ERROR_CODE = "workproduct_registration_missing";
const BLOCK_ACTION = "issue.artifact_work_product_missing_auto_blocked";

async function countBlockActivityRows(fixture: WikiLessonFixture, companyId: string) {
  return fixture.db
    .select({ id: activityLog.id, details: activityLog.details })
    .from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, BLOCK_ACTION)));
}

async function waitForSecondBlock(fixture: WikiLessonFixture, companyId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await countBlockActivityRows(fixture, companyId);
    if (rows.length >= 2) return rows;
    if (Date.now() >= deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function invokeAndWait(
  fixture: WikiLessonFixture,
  agentId: string,
  issueId: string,
  missionId?: string,
) {
  const run = await fixture.heartbeat.invoke(
    agentId,
    "on_demand",
    missionId ? { issueId, missionId } : { issueId },
    "manual",
    { actorType: "system", actorId: "test-suite" },
  );
  expect(run).not.toBeNull();
  return waitForRunTerminal(fixture.heartbeat, run!.id);
}

/**
 * [S4-1 첫 조각] missing workProduct 등록 게이트가 이슈를 block 할 때마다 해당 (company, agent)
 * 에 정확히 하나의 audience='agent' wiki 교훈이 남고, 커밋된 트랜잭션 뒤에만 기록되며, wiki 쓰기
 * 실패는 게이트·재시도·이슈 처분을 바꾸지 않는지 검증한다. 교훈은 side record 로 실행 권한이 아니며
 * 다음 run 의 프롬프트 주입 경로로만 소비된다.
 */
describe("heartbeat missing-registration wiki lesson (legacy release exit)", () => {
  let fixture!: WikiLessonFixture;

  beforeAll(async () => {
    fixture = await startWikiLessonFixture("wiki-lesson-legacy-");
  }, 120_000);

  afterEach(async () => {
    await fixture.cleanupBetweenTests();
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("a: a succeeded run without registered workProduct blocks the issue and records one agent-audience lesson", async () => {
    const seed = await seedProducerIssue(fixture.db);
    executeSpy.mockImplementation(async () => successfulAdapterResult());

    const finalized = await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);
    expect(finalized.status).toBe("succeeded");
    const issue = await waitForIssueStatus(fixture.db, seed.issueId, "blocked");
    expect(issue?.executionRunId).toBeNull();
    expect(issue?.checkoutRunId).toBeNull();

    const entries = await waitForWikiEntries(fixture.db, seed.companyId);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      pattern: "workProduct 미등록",
      errorCode: MISSING_REGISTRATION_ERROR_CODE,
      audience: "agent",
      status: "active",
      agentId: seed.agentId,
      missionId: seed.missionId,
      stepId: null,
    });

    const comments = await fixture.db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, seed.issueId));
    expect(comments.some((comment) => comment.body.includes("workProduct registration missing"))).toBe(true);
  });

  it("b: a second block on the same issue past the retry budget reuses the same entry with frequency 2", async () => {
    const seed = await seedProducerIssue(fixture.db);
    executeSpy.mockImplementation(async () => successfulAdapterResult());

    await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);
    await waitForIssueStatus(fixture.db, seed.issueId, "blocked");

    // 첫 게이트 적중은 등록 전용 재시도 1회(예산 1)를 큐잉하고, 그 재시도 run 이 같은 이슈를
    // 다시 block 시킨다(attempt 2 — 예산 초과). 이 자연스러운 흐름이 곧 '두 번째 차단'이다.
    const blocks = await waitForSecondBlock(fixture, seed.companyId);
    expect(blocks).toHaveLength(2);
    const attempts = blocks.map((row) => (row.details as Record<string, unknown>)?.attempt).sort();
    expect(attempts).toEqual([1, 2]);
    expect((blocks.find((row) => (row.details as Record<string, unknown>)?.attempt === 2)?.details as Record<string, unknown>)?.recoveryAction).toBeUndefined();

    const finalRows = await waitForWikiEntryFrequency(fixture.db, seed.companyId, 2);
    expect(finalRows).toHaveLength(1);
    expect(finalRows[0]?.frequency).toBe(2);

    const retryWakes = await fixture.db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, seed.companyId),
        eq(agentWakeupRequests.reason, "work_product_registration_retry"),
      ));
    expect(retryWakes).toHaveLength(1);
  });

  it("c: the blocked agent's next run gets the lesson injected; another agent does not", async () => {
    const seed = await seedProducerIssue(fixture.db);
    executeSpy.mockImplementation(async () => successfulAdapterResult());

    await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);
    await waitForIssueStatus(fixture.db, seed.issueId, "blocked");
    await waitForSecondBlock(fixture, seed.companyId);
    const entries = await waitForWikiEntries(fixture.db, seed.companyId);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    await settleWikiRecording(fixture.db);

    const prompts: string[] = [];
    const otherPrompts: string[] = [];
    const otherAgentId = await seedSecondaryAgent(fixture.db, seed.companyId);
    const sameAgentIssue = await seedPlainIssue(fixture.db, seed.companyId, seed.agentId);
    const otherAgentIssue = await seedPlainIssue(fixture.db, seed.companyId, otherAgentId);
    executeSpy.mockImplementation(async (context) => {
      if (context.agent.id === seed.agentId) {
        prompts.push(String(context.config?.promptTemplate ?? ""));
      } else if (context.agent.id === otherAgentId) {
        otherPrompts.push(String(context.config?.promptTemplate ?? ""));
      }
      return successfulAdapterResult();
    });

    await invokeAndWait(fixture, seed.agentId, sameAgentIssue);
    await invokeAndWait(fixture, otherAgentId, otherAgentIssue);

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("과거 실패 교훈");
    expect(prompts[0]).toContain("workProduct 미등록");
    expect(otherPrompts).toHaveLength(1);
    expect(otherPrompts[0]).not.toContain("과거 실패 교훈");
    expect(otherPrompts[0]).not.toContain("workProduct 미등록");
  });

  it("d: a failing wiki write leaves the block and the registration retry unchanged", async () => {
    const seed = await seedProducerIssue(fixture.db);
    wikiSpy.failAll = true;
    executeSpy.mockImplementation(async () => successfulAdapterResult());

    const finalized = await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);
    expect(finalized.status).toBe("succeeded");
    const issue = await waitForIssueStatus(fixture.db, seed.issueId, "blocked");
    expect(issue?.executionRunId).toBeNull();

    await settleWikiRecording(fixture.db);
    expect(wikiSpy.calls.filter((call) => call.errorCode === MISSING_REGISTRATION_ERROR_CODE).length).toBeGreaterThanOrEqual(1);
    const entries = await fixture.db
      .select()
      .from(agentWikiEntries)
      .where(eq(agentWikiEntries.companyId, seed.companyId));
    expect(entries).toHaveLength(0);

    const comments = await fixture.db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, seed.issueId));
    expect(comments.some((comment) => comment.body.includes("workProduct registration missing"))).toBe(true);
    const blocks = await countBlockActivityRows(fixture, seed.companyId);
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    const firstBlock = blocks.find((row) => (row.details as Record<string, unknown>)?.attempt === 1);
    expect((firstBlock?.details as Record<string, unknown>)?.recoveryAction).toBe("registration_retry_queued");
    const retryWakes = await fixture.db
      .select({ id: agentWakeupRequests.id })
      .from(agentWakeupRequests)
      .where(and(
        eq(agentWakeupRequests.companyId, seed.companyId),
        eq(agentWakeupRequests.reason, "work_product_registration_retry"),
      ));
    expect(retryWakes.length).toBeGreaterThanOrEqual(1);
  });

  it("e: a commit-time transaction failure after the block branch ran records no lesson", async () => {
    const seed = await seedProducerIssue(fixture.db);
    // 커밋 시점에만 발화하는 지연 제약 트리거 — 게이트 코멘트 insert 가 커밋에서 실패하게 해서,
    // "블록 분기는 실행됐지만 트랜잭션이 롤백"인 상황을 만든다. 어댑터 실행 안에서 생성해
    // 런 시작 이전 커밋들에는 영향을 주지 않는다.
    await fixture.db.execute(sql`
      create or replace function wiki_lesson_commit_fail() returns trigger as $$
      begin
        if new.body like '%workProduct registration missing%' then
          raise exception 'forced commit failure after missing-registration gate';
        end if;
        return new;
      end $$ language plpgsql`);
    await fixture.db.execute(sql`
      create constraint trigger wiki_lesson_commit_fail_trg
      after insert on issue_comments
      deferrable initially deferred
      for each row execute function wiki_lesson_commit_fail()`);

    try {
      executeSpy.mockImplementation(async () => successfulAdapterResult());
      await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);

      await settleWikiRecording(fixture.db);
      expect(wikiSpy.calls.filter((call) => call.errorCode === MISSING_REGISTRATION_ERROR_CODE)).toHaveLength(0);
      const entries = await fixture.db
        .select()
        .from(agentWikiEntries)
        .where(eq(agentWikiEntries.companyId, seed.companyId));
      expect(entries).toHaveLength(0);

      // 트랜잭션이 커밋 시점에 실패해 롤백됐으므로 게이트 처분도 남지 않는다.
      const [issue] = await fixture.db.select().from(issues).where(eq(issues.id, seed.issueId));
      expect(issue?.status).not.toBe("blocked");
      const comments = await fixture.db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, seed.issueId));
      expect(comments.some((comment) => comment.body.includes("workProduct registration missing"))).toBe(false);
      expect(await countBlockActivityRows(fixture, seed.companyId)).toHaveLength(0);
    } finally {
      await fixture.db.execute(sql`drop trigger if exists wiki_lesson_commit_fail_trg on issue_comments`);
      await fixture.db.execute(sql`drop function if exists wiki_lesson_commit_fail()`);
    }
  });

  it("f: a run that registers the artifact records no lesson", async () => {
    const seed = await seedProducerIssue(fixture.db);
    const artifactPath = path.join(seed.missionOutputRoot, "runs", "run-1", "steps", "draft", "deliverable.md");
    executeSpy.mockImplementation(async () => {
      await fs.mkdir(path.dirname(artifactPath), { recursive: true });
      await fs.writeFile(artifactPath, "# ok\n", "utf8");
      await fixture.db.insert(issueWorkProducts).values({
        companyId: seed.companyId,
        issueId: seed.issueId,
        type: "document",
        provider: "local",
        externalId: artifactPath,
        title: "deliverable.md",
        status: "active",
        isPrimary: true,
        metadata: { path: artifactPath },
      });
      return successfulAdapterResult();
    });

    const finalized = await invokeAndWait(fixture, seed.agentId, seed.issueId, seed.missionId);
    expect(finalized.status).toBe("succeeded");
    await waitForIssueStatus(fixture.db, seed.issueId, "done");

    await settleWikiRecording(fixture.db);
    expect(wikiSpy.calls.filter((call) => call.errorCode === MISSING_REGISTRATION_ERROR_CODE)).toHaveLength(0);
    const entries = await fixture.db
      .select()
      .from(agentWikiEntries)
      .where(eq(agentWikiEntries.companyId, seed.companyId));
    expect(entries).toHaveLength(0);
  });
});
