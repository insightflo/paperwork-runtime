import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDb,
  workflowRecoveryAuthorities,
  workflowRuns,
  workflowTerminalDecisions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { retryIssueLessToolWorkflowStepInternal } from "../services/workflow/retry-issue-less-manual.js";
import { loadWorkflowExecutionContext } from "../services/workflow/workflow-execution-context.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip retry issue-less lock-order test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function canonicalMissionWriter(db: TestDb, ids: { companyId: string; missionId: string }, events: string[],
  pidReady: ReturnType<typeof barrier>, setPid: (pid: number) => void) {
  return () => db.transaction(async (tx) => {
    const [session] = await tx.execute(sql`select pg_backend_pid() as pid`);
    setPid(Number((session as { pid?: number } | undefined)?.pid));
    pidReady.resolve();
    await lockMissionTerminalFence(tx, ids.companyId, ids.missionId);
    events.push("B:fence-acquired");
    await tx.execute(sql`select id from missions where id = ${ids.missionId}
      and company_id = ${ids.companyId} for update`);
    events.push("B:mission-row-acquired");
  });
}

async function waitForLockWait(db: TestDb, pid: number) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = await db.execute(sql`select query, wait_event_type from pg_stat_activity where pid = ${pid}`);
    const row = rows[0] as { query?: string; wait_event_type?: string } | undefined;
    if (row?.wait_event_type === "Lock") return row.query ?? "";
    if (Date.now() >= deadline) throw new Error("opposing writer lock wait was not observed");
    await sleep(10);
  }
}

function postgresErrorCode(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  return String((error as { code?: unknown }).code ?? "");
}

describeEmbeddedPostgres("retry issue-less manual lock order (embedded PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seedDb: TestDb;
  let retryDb: TestDb;
  let opposingDb: TestDb;
  const tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("retry-issue-less-lock-order-");
    seedDb = createDb(tempDb.connectionString);
    retryDb = createDb(tempDb.connectionString);
    opposingDb = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([
      seedDb.$client.end({ timeout: 5 }),
      retryDb.$client.end({ timeout: 5 }),
      opposingDb.$client.end({ timeout: 5 }),
    ]);
    await tempDb?.cleanup();
    for (const root of tempRoots.filter(Boolean)) rmSync(root, { recursive: true, force: true });
  });

  it("retry acceptance fences the mission before recoverTerminalRun re-enters lockUnreplacedRun", async () => {
    const scenario = await seedToolRecoveryScenario({ db: seedDb, artifactExists: false });
    tempRoots.push(scenario.tempRoot);
    await seedDb.insert(workflowTerminalDecisions).values({
      companyId: scenario.companyId,
      workflowRunId: scenario.workflowRunId,
      decidedAuthorityVersion: 0,
      decision: "failed",
      policyCause: "recovery_deadline_hard",
      discoveryPath: "stuck_diagnostic",
      origin: "reconciler",
      reason: "retry issue-less lock-order regression",
      recoveryGate: {},
    });

    const events: string[] = [];
    const errors: unknown[] = [];
    const entered = barrier(), release = barrier(), opposingPidReady = barrier();
    let opposingPid = 0;
    let retryStepRunId: string | null = null;
    const retryPromise = (async () => {
      try {
        const result = await retryIssueLessToolWorkflowStepInternal({
          db: retryDb,
          companyId: scenario.companyId,
          runId: scenario.workflowRunId,
          stepId: "collect-us-stockflow",
          recoveryRequestReference: `retry-lock-order:${randomUUID()}`,
          expectedFailure: {
            stepRunId: scenario.stepRunId,
            authorityVersion: 0,
            executionGeneration: 0,
            dispatchRequestId: null,
          },
          validateIntent: async () => {
            events.push("A:retry-critical-section");
            entered.resolve();
            await release.promise;
            return true;
          },
          loadWorkflowExecutionContext: loadWorkflowExecutionContext as never,
          isIssueLessToolStep: () => true,
          resetUnlaunchedTerminalStepRuns: async () => [],
          syncWorkflowRunState: async () => ({ status: "running" }) as never,
        } as Parameters<typeof retryIssueLessToolWorkflowStepInternal>[0]);
        retryStepRunId = result?.stepRunId ?? null;
      } catch (error) {
        errors.push(error);
      }
    })();
    const opposing = canonicalMissionWriter(opposingDb, scenario, events, opposingPidReady, (pid) => { opposingPid = pid; });

    let opposingPromise: Promise<void> | undefined;
    let opposingWaitQuery = "";
    let coordinationError: unknown = null;
    try {
      await entered.promise;
      opposingPromise = opposing().catch((error) => { errors.push(error); });
      await opposingPidReady.promise;
      try {
        opposingWaitQuery = await waitForLockWait(seedDb, opposingPid);
      } catch (error) {
        coordinationError = error;
      }
      release.resolve();
      await Promise.all([retryPromise, opposingPromise]);
    } finally {
      release.resolve();
      await Promise.allSettled([retryPromise, ...(opposingPromise ? [opposingPromise] : [])]);
    }

    expect(coordinationError).toBeNull();
    expect(opposingWaitQuery).toContain("pg_advisory_xact_lock");
    const errorCodes = errors.map(postgresErrorCode).filter(Boolean);
    expect(errorCodes).not.toContain("40P01");
    expect(errors).toEqual([]);
    expect(retryStepRunId).toBe(scenario.stepRunId);
    expect(events).toContain("A:retry-critical-section");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");

    const [run] = await seedDb.select().from(workflowRuns).where(eq(workflowRuns.id, scenario.workflowRunId));
    expect(run).toMatchObject({ status: "running", dispatchAuthorityVersion: 1 });
    const authorities = await seedDb.select().from(workflowRecoveryAuthorities)
      .where(eq(workflowRecoveryAuthorities.workflowRunId, scenario.workflowRunId));
    expect(authorities).toHaveLength(1);
    expect(authorities[0]).toMatchObject({ recoveryKind: "supervision_tool_retry", resultingAuthorityVersion: 1 });
  }, 60_000);
});
