import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { agentWikiEntries, agents, companies, createDb, issues, missions, type Db } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./embedded-postgres.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../../services/heartbeat-execution-tracker.js";
import { cleanupHeartbeatBudgetFixture } from "./heartbeat-budget-cleanup-fixture.js";
import type { RecordFailureInput } from "../../services/agent-wiki.js";

// The only execution double: never start a CLI/provider or make a network request.
const executeSpy = vi.hoisted(() => vi.fn());
// [wiki lesson test] recordFailure는 fire-and-forget 이라 행 유무만으로는 "호출 안 됨"을 증명할 수
//   없다. agent-wiki 모듈을 같은 구현으로 감싸 호출을 기록하고, failNext 플래그로 한 건을
//   reject 시켜 wiki 쓰기 실패를 시뮬레이션한다(heartbeat 는 .catch 로 삼킨다).
const wikiSpy = vi.hoisted(() => ({
  calls: [] as RecordFailureInput[],
  failAll: false,
}));

vi.mock("../../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({
    supportsLocalAgentJwt: false,
    execute: executeSpy,
  })),
  runningProcesses: new Map(),
}));

vi.mock("../../services/agent-wiki.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/agent-wiki.js")>();
  return {
    ...actual,
    agentWikiService: (db: unknown) => {
      const service = actual.agentWikiService(db as never);
      return {
        ...service,
        recordFailure: (input: RecordFailureInput) => {
          wikiSpy.calls.push(input);
          if (wikiSpy.failAll) {
            return Promise.reject(new Error("forced agent-wiki recordFailure failure"));
          }
          return service.recordFailure(input);
        },
      };
    },
  };
});

export { executeSpy, wikiSpy };

export function successfulAdapterResult() {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    usage: null,
    provider: "test",
    model: "test-model",
    resultJson: null,
    runtimeServices: [],
  };
}

export type WikiLessonFixture = {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  cleanup(): Promise<void>;
  cleanupBetweenTests(): Promise<void>;
};

export async function startWikiLessonFixture(prefix: string): Promise<WikiLessonFixture> {
  const tempDb = await startEmbeddedPostgresTestDatabase(prefix);
  const db = createDb(tempDb.connectionString);
  return {
    db,
    heartbeat: heartbeatService(db),
    cleanup: async () => {
      await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
      await db.$client.end({ timeout: 5 });
      await tempDb.cleanup();
    },
    cleanupBetweenTests: async () => {
      await db.delete(agentWikiEntries);
      await cleanupHeartbeatBudgetFixture(db);
      wikiSpy.calls.length = 0;
      wikiSpy.failAll = false;
      executeSpy.mockReset();
    },
  };
}

export async function waitForRunTerminal(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && run.status !== "queued" && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for run ${runId} to finish`);
}

export async function waitForIssueStatus(db: Db, issueId: string, expected: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (issue?.status === expected) return issue;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for issue ${issueId} to become ${expected}`);
}

/** fire-and-forget wiki 기록은 커밋 직후 비동기로 들어가므로 유계 폴링으로 기다린다. */
export async function waitForWikiEntries(db: Db, companyId: string, minimumCount = 1) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await db
      .select()
      .from(agentWikiEntries)
      .where(eq(agentWikiEntries.companyId, companyId));
    if (rows.length >= minimumCount) return rows;
    if (Date.now() >= deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** 재발(dedup frequency 증가)도 비동기로 반영되므로 목표 빈도에 도달할 때까지 유계 폴링한다. */
export async function waitForWikiEntryFrequency(
  db: Db,
  companyId: string,
  expectedFrequency: number,
  deadlineMs = 10_000,
) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const rows = await db
      .select()
      .from(agentWikiEntries)
      .where(eq(agentWikiEntries.companyId, companyId));
    if (rows.length === 1 && (rows[0]?.frequency ?? 0) >= expectedFrequency) return rows;
    if (Date.now() >= deadline) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** 실행 트래킹이 빈 뒤 잠깐의 정착 창을 더해 "호출 없음" 판정이 늦은 호출을 놓치지 않게 한다. */
export async function settleWikiRecording(db: Db) {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 300));
}

export async function seedProducerIssue(
  db: Db,
): Promise<{
  companyId: string;
  agentId: string;
  missionId: string;
  issueId: string;
  missionOutputRoot: string;
}> {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const missionId = randomUUID();
  const issueId = randomUUID();
  const workProductRoot = `/tmp/heartbeat-wiki-lesson/${companyId}/produced_work`;
  const missionOutputRoot = `${workProductRoot}/missions/${missionId}`;
  await db.insert(companies).values({
    id: companyId,
    name: "Wiki Lesson Co",
    issuePrefix: `WL${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
    workProductRoot,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Producer",
    role: "writer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: { promptTemplate: "Produce the deliverable." },
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId: agentId,
    title: "wiki lesson mission",
    status: "active",
  });
  await db.insert(issues).values({
    id: issueId,
    companyId,
    missionId,
    identifier: `WL-${missionId.slice(0, 6)}`,
    title: "Draft deliverable",
    description: [
      "Deliverable output (use exactly this directory):",
      `- ${missionOutputRoot}`,
      "- Then finish your run output with one line: [ARTIFACT]: <absolute path of the file you wrote there>.",
    ].join("\n"),
    status: "todo",
    assigneeAgentId: agentId,
    originKind: "workflow_execution",
  });
  return { companyId, agentId, missionId, issueId, missionOutputRoot };
}

/** 두 번째 에이전트(주입 비교 대상)를 같은 회사에 추가한다. */
export async function seedSecondaryAgent(db: Db, companyId: string): Promise<string> {
  const agentId = randomUUID();
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: `Other Agent ${agentId.slice(0, 6)}`,
    role: "writer",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: { promptTemplate: "Produce the deliverable." },
    runtimeConfig: {},
    permissions: {},
  });
  return agentId;
}

/** 주입 비교용 미션 없는 단순 이슈 — 게이트 대상이 아니다. */
export async function seedPlainIssue(db: Db, companyId: string, agentId: string): Promise<string> {
  const issueId = randomUUID();
  await db.insert(issues).values({
    id: issueId,
    companyId,
    identifier: `WL-${issueId.slice(0, 6)}`,
    title: "Plain follow-up task",
    description: "No deliverable gate applies here.",
    status: "todo",
    assigneeAgentId: agentId,
  });
  return issueId;
}
