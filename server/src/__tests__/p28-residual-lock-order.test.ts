import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  agents, agentToolGrants, companies, createDb, heartbeatRuns, issues, issueWorkProducts,
  missions, toolDefinitions, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowTerminalDecisions, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import { createCommitSourceHarness, issueC02 } from "./helpers/c02-fixture.js";
import { createFrozenRun } from "./helpers/workflow-frozen-execution-fixture.js";
import { lockMissionTerminalFence } from "../services/missions/terminal-cleanup-fence.js";
import { acceptIssued } from "../services/workflow/control-flow/qa-correction-followup-reconcile.js";
import {
  createReplacementRootNotifications, withReplacementRootNotificationDb,
} from "../services/issue-assignment-wakeup.js";
import { executeOwnerUnblockPromotion } from "../services/missions/mission-owner-promote-unblock.js";
import { setWorkflowToolStepExecutor } from "../services/workflow/dag-engine.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip p28 residual lock-order test: ${support.reason ?? "unsupported"}`);

type TestDb = ReturnType<typeof createDb>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function watch(promise: Promise<unknown>, errors: unknown[]) {
  return promise.catch((error) => { errors.push(error); });
}
function canonicalMissionWriter(db: TestDb, ids: { companyId: string; missionId: string }, events: string[], hooks: {
  afterFence?: () => Promise<void>; onPid?: (pid: number) => void; pidReady?: ReturnType<typeof barrier>;
} = {}) {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`select pg_backend_pid() as pid`);
    hooks.onPid?.(Number((rows[0] as { pid?: number } | undefined)?.pid));
    hooks.pidReady?.resolve();
    await lockMissionTerminalFence(tx as unknown as Db, ids.companyId, ids.missionId);
    events.push("B:fence-acquired");
    await hooks.afterFence?.();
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
    if (Date.now() >= deadline) throw new Error("lock wait was not observed");
    await sleep(10);
  }
}
async function waitForQueryLock(db: TestDb, needle: string, pid?: number) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const rows = pid
      ? await db.execute(sql`select pid, query from pg_stat_activity where pid = ${pid} and wait_event_type = 'Lock'`)
      : await db.execute(sql`select pid, query from pg_stat_activity where wait_event_type = 'Lock'`);
    const row = (rows as { pid: number; query?: string }[]).find((candidate) => candidate.query?.includes(needle));
    if (row) return row;
    if (Date.now() >= deadline) throw new Error(`lock wait for ${needle} was not observed`);
    await sleep(10);
  }
}
async function assertNoLockOrderErrors(errors: unknown[]) {
  const codes = errors.map((error) => (error as { code?: string })?.code).filter(Boolean);
  expect(codes).not.toContain("40P01");
  expect(errors).toEqual([]);
}

async function seedOwnerPromotion(db: TestDb) {
  const companyId = randomUUID(), ownerAgentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID();
  const sourceIssueId = randomUUID(), unblockIssueId = randomUUID(), ownerIssueId = randomUUID();
  const delegatedHeartbeatId = randomUUID(), heartbeatRunId = randomUUID();
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "p28-owner-")));
  const file = path.join(root, "report.json");
  await writeFile(file, '{"report":"rescued"}');
  await db.insert(companies).values({ id: companyId, name: "P28 owner", issuePrefix: companyId.slice(0, 8), workProductRoot: root });
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
  await db.insert(missions).values({ id: missionId, companyId, title: "P28 owner mission", ownerAgentId, status: "active" });
  await db.insert(issues).values([
    { id: sourceIssueId, companyId, missionId, title: "Report", originKind: "workflow_execution", status: "done" },
    { id: unblockIssueId, companyId, missionId, title: "Unblock", originKind: "mission_main_executor_unblock",
      originId: sourceIssueId, assigneeAgentId: ownerAgentId, status: "done" },
    { id: ownerIssueId, companyId, missionId, title: "Owner action", originKind: "mission_main_executor_unblock",
      originId: sourceIssueId, assigneeAgentId: ownerAgentId, status: "done" },
  ]);
  await db.insert(heartbeatRuns).values([
    { id: delegatedHeartbeatId, companyId, agentId: ownerAgentId, issueId: unblockIssueId, status: "succeeded" },
    { id: heartbeatRunId, companyId, agentId: ownerAgentId, issueId: ownerIssueId, status: "succeeded" },
  ]);
  const product = (await db.insert(issueWorkProducts).values({ companyId, issueId: sourceIssueId,
    type: "document", title: "report.json", provider: "local_file", status: "active", createdByRunId: delegatedHeartbeatId,
    metadata: { path: file, workflowProducer: { schemaVersion: "workflow.delegated-work-product-producer.v1",
      kind: "mission_owner_unblock_source", companyId, missionId, sourceIssueId,
      delegatedFromIssueId: unblockIssueId, heartbeatRunId: delegatedHeartbeatId, executionGeneration: null } },
  }).returning())[0]!;
  const [tool] = await db.insert(toolDefinitions).values({ companyId, name: "inspect-report", adapterType: "builtin",
    adapterConfig: { command: `${process.execPath} -e console.log` } }).returning();
  await db.insert(agentToolGrants).values({ companyId, agentId: ownerAgentId, toolId: tool!.id, grantedBy: "p28-test" });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "P28 owner workflow", stepsJson: [
    { id: "report", name: "Report", type: "agent", agentId: ownerAgentId, dependencies: [] },
    { id: "inspect", name: "Inspect", type: "tool", agentId: "", toolNames: ["inspect-report"], dependencies: ["report"],
      toolArgs: { reportPath: "{$steps.report.workProductPath}" },
      workProductSelectors: { report: { type: "document", title: "report.json" } } },
  ] });
  const run = await createFrozenRun(db, { companyId, workflowId, missionId });
  await db.update(workflowRuns).set({ status: "failed", startedAt: new Date(), completedAt: new Date() })
    .where(eq(workflowRuns.id, run.id));
  await db.insert(workflowStepRuns).values([
    { workflowRunId: run.id, stepId: "report", issueId: sourceIssueId, status: "completed", completedAt: new Date() },
    { workflowRunId: run.id, stepId: "inspect", status: "failed", completedAt: new Date(),
      lastDispatchRequestId: "p28-failed-dispatch",
      metadata: { toolInvocation: { dispatchError: "workproduct_selector_provenance_missing" } } },
  ]);
  const [consumer] = await db.select().from(workflowStepRuns)
    .where(eq(workflowStepRuns.workflowRunId, run.id));
  const [failedConsumer] = (await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.workflowRunId, run.id)))
    .filter((row) => row.stepId === "inspect");
  const [failedRun] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, run.id));
  await db.insert(workflowTerminalDecisions).values({ companyId, workflowRunId: run.id,
    decidedAuthorityVersion: failedRun!.dispatchAuthorityVersion, decision: "failed",
    policyCause: "recovery_deadline_hard", discoveryPath: "stuck_diagnostic", origin: "reconciler" });
  return { root, companyId, ownerAgentId, missionId, ownerIssueId, heartbeatRunId, product,
    run: { ...run, dispatchAuthorityVersion: failedRun!.dispatchAuthorityVersion },
    consumer: failedConsumer ?? consumer! };
}

describeEmbeddedPostgres("p28 residual lock order (embedded PostgreSQL)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    setWorkflowToolStepExecutor(null);
    while (cleanups.length) await cleanups.pop()!();
  });

  it("acceptIssued fences before its mission row while an opposing canonical writer waits", async () => {
    const owned = await createCommitSourceHarness();
    cleanups.push(owned.close);
    const c = await issueC02(owned);
    const ids = { companyId: c.s.p.companyId, missionId: c.s.p.missionId };
    const events: string[] = [], errors: unknown[] = [];
    const holdDb = owned.connect(), firstDb = owned.connect(), secondDb = owned.connect(), writerDb = owned.connect();
    const targetStepRunId = c.followup.target.stepRunId;
    const stepLocked = barrier(), releaseStep = barrier();
    const hold = watch(holdDb.transaction(async (tx) => {
      await tx.execute(sql`select id from workflow_step_runs where id = ${targetStepRunId} for update`);
      stepLocked.resolve();
      await releaseStep.promise;
    }), errors);
    await stepLocked.promise;
    const firstFence = barrier(), releaseFirst = barrier();
    const first = watch(canonicalMissionWriter(firstDb, ids, events, {
      afterFence: async () => { firstFence.resolve(); await releaseFirst.promise; },
    }), errors);
    await firstFence.promise;
    const accept = watch(withReplacementRootNotificationDb(writerDb, createReplacementRootNotifications(),
      () => acceptIssued(writerDb, c.s.p, c.appliedRow.id)), errors);
    const waitingWriter = await waitForQueryLock(owned.db, "pg_advisory_xact_lock");
    expect(waitingWriter.query).toContain("pg_advisory_xact_lock");
    releaseFirst.resolve();
    await first;
    expect(errors).toEqual([]);
    await waitForQueryLock(owned.db, "workflow_step_runs", waitingWriter.pid);
    const secondPidReady = barrier();
    let secondPid = 0;
    const second = watch(canonicalMissionWriter(secondDb, ids, events, {
      onPid: (pid) => { secondPid = pid; }, pidReady: secondPidReady,
    }), errors);
    await secondPidReady.promise;
    expect(await waitForLockWait(owned.db, secondPid)).toContain("pg_advisory_xact_lock");
    releaseStep.resolve();
    await Promise.all([accept, second, hold]);
    await assertNoLockOrderErrors(errors);
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);

  it("owner promote-unblock fences before its mission row while an opposing canonical writer waits", async () => {
    const owned = await createCommitSourceHarness();
    cleanups.push(owned.close);
    const seeded = await seedOwnerPromotion(owned.db);
    cleanups.push(() => rm(seeded.root, { recursive: true, force: true }));
    setWorkflowToolStepExecutor(async () => ({ accepted: true }));
    const ids = { companyId: seeded.companyId, missionId: seeded.missionId };
    const events: string[] = [], errors: unknown[] = [];
    const firstDb = owned.connect(), secondDb = owned.connect(), writerDb = owned.connect();
    const firstFence = barrier(), releaseFirst = barrier();
    const first = watch(canonicalMissionWriter(firstDb, ids, events, {
      afterFence: async () => { firstFence.resolve(); await releaseFirst.promise; },
    }), errors);
    await firstFence.promise;
    const entered = barrier(), releaseOwner = barrier();
    let validations = 0, ownerResult: { state?: string; reasonCode?: string | null } | undefined;
    const actionId = randomUUID();
    const request = { schemaVersion: 1 as const, missionId: seeded.missionId,
      ownerActionIssueId: seeded.ownerIssueId, actionRequestId: randomUUID(), expectedIntentEventId: null,
      ownerDecisionEventId: null, action: { operation: "promote_unblock_product" as const,
        productId: seeded.product.id, producerStepId: "report", target: { kind: "tool_step" as const,
          workflowRunId: seeded.run.id, stepRunId: seeded.consumer.id,
          expectedAuthorityVersion: seeded.run.dispatchAuthorityVersion,
          expectedExecutionGeneration: seeded.consumer.executionGeneration,
          failedDispatchRequestId: seeded.consumer.lastDispatchRequestId } } };
    const owner = watch((async () => {
      ownerResult = await executeOwnerUnblockPromotion({ db: writerDb, companyId: seeded.companyId,
        agentId: seeded.ownerAgentId, heartbeatRunId: seeded.heartbeatRunId },
        request as Parameters<typeof executeOwnerUnblockPromotion>[1], actionId, async () => {
          validations += 1;
          if (validations === 2) { entered.resolve(); await releaseOwner.promise; }
          return true;
        });
    })(), errors);
    const waitingWriter = await waitForQueryLock(owned.db, "pg_advisory_xact_lock");
    expect(waitingWriter.query).toContain("pg_advisory_xact_lock");
    releaseFirst.resolve();
    await first;
    expect(errors).toEqual([]);
    await entered.promise;
    const secondPidReady = barrier();
    let secondPid = 0;
    const second = watch(canonicalMissionWriter(secondDb, ids, events, {
      onPid: (pid) => { secondPid = pid; }, pidReady: secondPidReady,
    }), errors);
    await secondPidReady.promise;
    expect(await waitForLockWait(owned.db, secondPid)).toContain("pg_advisory_xact_lock");
    releaseOwner.resolve();
    await Promise.all([owner, second]);
    await assertNoLockOrderErrors(errors);
    expect(ownerResult?.state).not.toBe("blocked");
    expect(events).toContain("B:fence-acquired");
    expect(events).toContain("B:mission-row-acquired");
  }, 60_000);
});
