import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  activityLog, agentWakeupRequests, agents, companies, createDb, heartbeatRuns, instanceSettings,
  issueComments, issues, type Db,
} from "@paperwork/db";
import type { AdapterExecutionContext } from "../adapters/types.js";
import { heartbeatService } from "../services/heartbeat.js";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// S1-12 regression: a finished successful ordinary (non-closeout) run must not release an issue
// that another live run owns. The release path selects the issue by issues.id = run.issueId and
// clears the owner columns without an owner check, so a live owner that took the issue while this
// run's adapter ran (pause-child transfer, review checkout, adopted checkout) would be erased and
// the issue auto-completed out from under it. The widened succeeded-run guard (the S1-11 closeout
// helper) must hold the release — status, owner columns, comments, activity and deferred wakes all
// stay exactly as they were, and the live owner's own later release performs the cleanup.
const adapter = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({ supportsLocalAgentJwt: false, execute: adapter }),
  runningProcesses: new Map(),
}));

const completed = {
  exitCode: 0, signal: null, timedOut: false, usage: null,
  provider: "test", model: "test", resultJson: null, runtimeServices: [],
};

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let root: string;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("succeeded-release-owner-");
  db = createDb(temp.connectionString);
  root = await mkdtemp(path.join(os.tmpdir(), "succeeded-release-owner-"));
  vi.stubEnv("PAPERCLIP_HOME", root);
  vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
  vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(root, "storage"));
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", "23".repeat(32));
  // The finalization V1 flag stays off by default; the one v1-liveness test turns it on
  // temporarily (lifecycleInFlightClause reads the flag on every call).
  await db.insert(instanceSettings).values({ singletonKey: "default" });
}, 60_000);

beforeEach(() => { adapter.mockReset().mockResolvedValue(completed); });

afterAll(async () => {
  await waitForHeartbeatExecutionsToDrain(db, 20_000).catch(() => undefined);
  await db?.$client.end();
  await temp?.cleanup();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
}, 60_000);

function invocationRunIds() {
  return adapter.mock.calls.map(([ctx]) => (ctx as AdapterExecutionContext).runId);
}

async function seedWorld() {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const secondAgentId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "S1-12 release owner", issuePrefix: randomUUID(), status: "active" });
  await db.insert(agents).values({
    id: agentId, companyId, name: "S1-12 executor", status: "idle", adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "S1-12 release owner" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 5, sessionCompaction: { maxRawInputTokens: 0 } } },
    permissions: {},
  });
  // Second agent of the same company: hosts the queued competing owner (a queued row on the
  // executor's own agent would be claimable by the agent's queue start and wreck the scenario).
  await db.insert(agents).values({
    id: secondAgentId, companyId, name: "S1-12 second owner", status: "idle", adapterType: "codex_local",
    adapterConfig: { cwd: root, promptTemplate: "S1-12 release owner" },
    runtimeConfig: { heartbeat: { maxConcurrentRuns: 1, sessionCompaction: { maxRawInputTokens: 0 } } },
    permissions: {},
  });
  const [issue] = await db.insert(issues).values({
    companyId, title: "S1-12 issue", status: "todo", assigneeAgentId: agentId,
  }).returning();
  return { companyId, agentId, secondAgentId, issueId: issue!.id };
}

async function runRow(id: string) {
  return (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, id)))[0] ?? null;
}

async function agentRow(id: string) {
  return (await db.select({ id: agents.id, status: agents.status }).from(agents).where(eq(agents.id, id)))[0] ?? null;
}

async function issueSnapshot(issueId: string) {
  const [row] = await db.select({
    status: issues.status,
    checkoutRunId: issues.checkoutRunId,
    executionRunId: issues.executionRunId,
  }).from(issues).where(eq(issues.id, issueId));
  if (!row) throw new Error("issue row disappeared");
  return row;
}

async function commentsFor(issueId: string) {
  return db.select({ id: issueComments.id }).from(issueComments).where(eq(issueComments.issueId, issueId));
}

async function activityActions(companyId: string, issueId: string) {
  // Issue-scoped activity only: the release path writes entityType "issue" rows; the run's own
  // settlement also emits run-scoped observability (run_harness.outcome, entityType
  // "heartbeat_run") asynchronously, which is not part of the issue release contract.
  return db.select({ action: activityLog.action }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId),
    eq(activityLog.entityType, "issue"),
    eq(activityLog.entityId, issueId),
  ));
}

async function wakeRow(id: string) {
  return (await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id)))[0] ?? null;
}

/** Which run an owner column names: the settling run, the competing run, or nobody. */
type OwnerRef = "settling" | "competing" | "none";

type CompetingOwner = {
  status: string;
  /** Agent that hosts the competing owner row (defaults to the executor; "second" for queued). */
  onSecondAgent?: boolean;
  finalizationVersion?: number;
  settledAt?: Date;
};

type ReleaseScenario = {
  competingRunId: string;
  checkoutOwner: OwnerRef;
  executionOwner: OwnerRef;
  owner: CompetingOwner;
};

type ScenarioSnapshot = {
  issue: Awaited<ReturnType<typeof issueSnapshot>>;
  comments: Awaited<ReturnType<typeof commentsFor>>;
  activity: Awaited<ReturnType<typeof activityActions>>;
};

/**
 * Starts a real ordinary (issue_assigned) run for the issue and, while its adapter executes,
 * installs the competing owner exactly as the live defect shapes do (pause-child transfer /
 * review checkout write both owner columns directly), plus one waiting deferred wake. Snapshots
 * the issue, its comments and the company's activity log right before the run settles, then
 * waits for the run to settle succeeded and drain.
 */
async function settleSucceededRunOverCompetingOwner(
  world: Awaited<ReturnType<typeof seedWorld>>,
  scenario: ReleaseScenario,
) {
  const { competingRunId, owner } = scenario;
  const ownerValue = (ref: OwnerRef, settlingRunId: string): string | null =>
    ref === "settling" ? settlingRunId : ref === "competing" ? competingRunId : null;
  // Holder object: the mock callback assigns it, and property narrowing resets at function
  // calls, so the post-drain guard below sees the declared type instead of the initial null.
  const captured: { snapshot: ScenarioSnapshot | null; deferredWakeId: string | null } = {
    snapshot: null, deferredWakeId: null,
  };
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    await db.insert(heartbeatRuns).values({
      id: competingRunId, companyId: world.companyId,
      agentId: owner.onSecondAgent ? world.secondAgentId : world.agentId,
      issueId: world.issueId,
      invocationSource: "automation", triggerDetail: "system", status: owner.status,
      ...(owner.finalizationVersion !== undefined ? { finalizationVersion: owner.finalizationVersion } : {}),
      ...(owner.settledAt !== undefined ? { settledAt: owner.settledAt } : {}),
      contextSnapshot: { issueId: world.issueId, source: "test_competing_owner" },
    });
    await db.update(issues).set({
      checkoutRunId: ownerValue(scenario.checkoutOwner, ctx.runId),
      executionRunId: ownerValue(scenario.executionOwner, ctx.runId),
    }).where(eq(issues.id, world.issueId));
    const deferredWakeId = randomUUID();
    captured.deferredWakeId = deferredWakeId;
    await db.insert(agentWakeupRequests).values({
      id: deferredWakeId, companyId: world.companyId, agentId: world.agentId,
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: world.issueId }, status: "deferred_issue_execution",
      requestKind: "issue_assigned", issueId: world.issueId,
      requestedByActorType: "system", requestedByActorId: "board",
    });
    captured.snapshot = {
      issue: await issueSnapshot(world.issueId),
      comments: await commentsFor(world.issueId),
      activity: await activityActions(world.companyId, world.issueId),
    };
    return completed;
  });

  const settlingRun = await heartbeatService(db).wakeup(world.agentId, {
    source: "assignment", triggerDetail: "board", reason: "issue_assigned",
    payload: { issueId: world.issueId },
    requestedByActorType: "user", requestedByActorId: "board",
  });
  if (!settlingRun?.id) throw new Error("issue_assigned wake did not bind a durable run");
  await vi.waitFor(() => {
    expect(invocationRunIds()).toContain(settlingRun.id);
  }, { timeout: 10_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const settled = await runRow(settlingRun.id);
  const snapshot = captured.snapshot;
  const deferredWakeId = captured.deferredWakeId;
  if (!snapshot || !deferredWakeId) throw new Error("scenario snapshot was not captured");
  return { settled, settlingRunId: settlingRun.id, snapshot, deferredWakeId };
}

/** A held release leaves the issue, comments, activity and the deferred wake untouched. */
async function expectHeldUnchanged(
  world: Awaited<ReturnType<typeof seedWorld>>,
  result: Awaited<ReturnType<typeof settleSucceededRunOverCompetingOwner>>,
) {
  expect(await issueSnapshot(world.issueId)).toEqual(result.snapshot.issue);
  expect(await commentsFor(world.issueId)).toEqual(result.snapshot.comments);
  expect(await activityActions(world.companyId, world.issueId)).toEqual(result.snapshot.activity);
  expect(await wakeRow(result.deferredWakeId)).toMatchObject({
    status: "deferred_issue_execution", runId: null, finishedAt: null, error: null,
  });
}

/** Today's release outcome for a succeeded non-owner run that is not held: auto-completion. */
async function expectCompletedAsToday(
  world: Awaited<ReturnType<typeof seedWorld>>,
  result: Awaited<ReturnType<typeof settleSucceededRunOverCompetingOwner>>,
) {
  expect(await issueSnapshot(world.issueId)).toMatchObject({
    status: "done", executionRunId: null, checkoutRunId: null,
  });
  expect(await commentsFor(world.issueId)).toHaveLength(1);
  const actions = await activityActions(world.companyId, world.issueId);
  expect(actions.some((row) => row.action === "issue.run_succeeded_auto_completed")).toBe(true);
  // The auto-complete branch returns before in-transaction deferred-wake promotion; today's
  // post-settle queue sweep then rejects the waiting wake because the issue is terminal.
  expect(await wakeRow(result.deferredWakeId)).toMatchObject({
    status: "failed", runId: null,
  });
}

it("A: holds when another running run owns both owner columns (status, columns, comments, activity, deferred wake unchanged)", async () => {
  const world = await seedWorld();
  const competingRunId = randomUUID();
  const result = await settleSucceededRunOverCompetingOwner(world, {
    competingRunId, checkoutOwner: "competing", executionOwner: "competing",
    owner: { status: "running" },
  });
  expect(result.settled?.status).toBe("succeeded");
  expect(result.snapshot.issue).toMatchObject({
    status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
  await expectHeldUnchanged(world, result);
}, 30_000);

it("B: holds when only checkoutRunId, and when only executionRunId, names the other live run", async () => {
  const checkoutOnly = await seedWorld();
  const competingCheckout = randomUUID();
  const checkoutOnlyResult = await settleSucceededRunOverCompetingOwner(checkoutOnly, {
    competingRunId: competingCheckout, checkoutOwner: "competing", executionOwner: "none",
    owner: { status: "running" },
  });
  expect(checkoutOnlyResult.settled?.status).toBe("succeeded");
  expect(checkoutOnlyResult.snapshot.issue).toMatchObject({
    status: "in_progress", executionRunId: null, checkoutRunId: competingCheckout,
  });
  await expectHeldUnchanged(checkoutOnly, checkoutOnlyResult);

  const executionOnly = await seedWorld();
  const competingExecution = randomUUID();
  const executionOnlyResult = await settleSucceededRunOverCompetingOwner(executionOnly, {
    competingRunId: competingExecution, checkoutOwner: "none", executionOwner: "competing",
    owner: { status: "running" },
  });
  expect(executionOnlyResult.settled?.status).toBe("succeeded");
  expect(executionOnlyResult.snapshot.issue).toMatchObject({
    status: "in_progress", executionRunId: competingExecution, checkoutRunId: null,
  });
  await expectHeldUnchanged(executionOnly, executionOnlyResult);
}, 45_000);

it("C: holds when the other owner is queued", async () => {
  const world = await seedWorld();
  const competingRunId = randomUUID();
  const result = await settleSucceededRunOverCompetingOwner(world, {
    competingRunId, checkoutOwner: "competing", executionOwner: "competing",
    owner: { status: "queued", onSecondAgent: true },
  });
  expect(result.settled?.status).toBe("succeeded");
  expect(result.snapshot.issue).toMatchObject({
    status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
  });
  await expectHeldUnchanged(world, result);
}, 30_000);

it("D: releases and completes exactly as today when the other owner is terminal", async () => {
  const world = await seedWorld();
  const competingRunId = randomUUID();
  const result = await settleSucceededRunOverCompetingOwner(world, {
    competingRunId, checkoutOwner: "competing", executionOwner: "competing",
    owner: { status: "succeeded", settledAt: new Date() },
  });
  expect(result.settled?.status).toBe("succeeded");
  await expectCompletedAsToday(world, result);
}, 30_000);

// "Other owner row missing" cannot be seeded against the real database: both owner columns have
// FK references to heartbeat_runs (onDelete: set null), so a deleted owner row always leaves the
// columns null rather than dangling. The missing-row branch of the guard stays covered by the
// unit-level fake in closeout-fallback-claim-classification.test.ts (no owner run rows → not held).

it("E: releases and completes exactly as today when this run owns one column and a live run the other", async () => {
  const world = await seedWorld();
  const competingRunId = randomUUID();
  const result = await settleSucceededRunOverCompetingOwner(world, {
    competingRunId, checkoutOwner: "competing", executionOwner: "settling",
    owner: { status: "running" },
  });
  expect(result.settled?.status).toBe("succeeded");
  expect(result.snapshot.issue).toMatchObject({
    status: "in_progress", executionRunId: result.settlingRunId, checkoutRunId: competingRunId,
  });
  await expectCompletedAsToday(world, result);
}, 30_000);

it("holds under the finalization V1 flag when the owner is finished but unsettled", async () => {
  const world = await seedWorld();
  await db.update(instanceSettings).set({ experimental: { enableHeartbeatFinalizationV1: true } });
  try {
    const competingRunId = randomUUID();
    const result = await settleSucceededRunOverCompetingOwner(world, {
      competingRunId, checkoutOwner: "competing", executionOwner: "competing",
      owner: { status: "succeeded", finalizationVersion: 1 },
    });
    expect(result.settled?.status).toBe("succeeded");
    expect(result.snapshot.issue).toMatchObject({
      status: "in_progress", executionRunId: competingRunId, checkoutRunId: competingRunId,
    });
    await expectHeldUnchanged(world, result);
  } finally {
    await db.update(instanceSettings).set({ experimental: {} });
  }
}, 30_000);

it("F: after the hold, the live owner's success releases the issue and promotes the deferred wake once", async () => {
  const world = await seedWorld();
  const deferredWakeId = randomUUID();
  // Gates: the executor waits until the competing owner has taken the issue; the competing owner
  // (a real run of the second agent, no issue binding so its claim never touches the issue) waits
  // until the executor's held release has been observed, then ends with success.
  let issueHandedOff!: () => void;
  const handoff = new Promise<void>(resolve => { issueHandedOff = resolve; });
  let releaseCompetingOwner!: () => void;
  const competingOwnerGate = new Promise<void>(resolve => { releaseCompetingOwner = resolve; });
  adapter.mockImplementation(async (ctx: AdapterExecutionContext) => {
    const context = ctx.context as Record<string, unknown>;
    if (context.role === "competing_owner") {
      // The live defect shape: while the executor runs, another run takes the issue (review-style
      // handoff — the issue moves to in_review) and a waiting wake is deferred for the issue.
      await db.update(issues).set({
        status: "in_review", checkoutRunId: ctx.runId, executionRunId: ctx.runId,
      }).where(eq(issues.id, world.issueId));
      await db.insert(agentWakeupRequests).values({
        id: deferredWakeId, companyId: world.companyId, agentId: world.agentId,
        source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: world.issueId }, status: "deferred_issue_execution",
        requestKind: "issue_assigned", issueId: world.issueId,
        requestedByActorType: "system", requestedByActorId: "board",
      });
      issueHandedOff();
      await competingOwnerGate;
      return completed;
    }
    await handoff;
    return completed;
  });

  const settlingRun = await heartbeatService(db).wakeup(world.agentId, {
    source: "assignment", triggerDetail: "board", reason: "issue_assigned",
    payload: { issueId: world.issueId },
    requestedByActorType: "user", requestedByActorId: "board",
  });
  if (!settlingRun?.id) throw new Error("issue_assigned wake did not bind a durable run");
  const competingRun = await heartbeatService(db).wakeup(world.secondAgentId, {
    source: "automation", triggerDetail: "system", reason: "test_competing_owner",
    contextSnapshot: { role: "competing_owner" },
    requestedByActorType: "system",
  });
  if (!competingRun?.id) throw new Error("competing owner wake did not bind a durable run");
  await vi.waitFor(() => {
    expect(invocationRunIds()).toContain(settlingRun.id);
    expect(invocationRunIds()).toContain(competingRun.id);
  }, { timeout: 10_000, interval: 50 });

  // The executor settles succeeded; its release must hold. The executor's agent returning to
  // idle is the positive settle-completion signal (the release runs before finalizeAgentStatus).
  await vi.waitFor(async () => {
    expect((await runRow(settlingRun.id))?.status).toBe("succeeded");
    expect((await agentRow(world.agentId))?.status).toBe("idle");
  }, { timeout: 20_000, interval: 50 });
  expect(await issueSnapshot(world.issueId)).toMatchObject({
    status: "in_review", checkoutRunId: competingRun.id, executionRunId: competingRun.id,
  });
  expect(await wakeRow(deferredWakeId)).toMatchObject({ status: "deferred_issue_execution", runId: null });
  expect(await commentsFor(world.issueId)).toHaveLength(0);

  // The live owner ends with success: its own release clears the review checkout (the issue is
  // released as today) and promotes the deferred wake exactly once. The promoted run belongs to
  // the executor's agent, is claimed by the post-release queue start, runs to success and clears
  // its own execution slot — no second promotion happens.
  releaseCompetingOwner();
  await vi.waitFor(async () => {
    expect((await runRow(competingRun.id))?.status).toBe("succeeded");
    expect((await agentRow(world.secondAgentId))?.status).toBe("idle");
  }, { timeout: 20_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
  const promotedRuns = await db.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns).where(eq(heartbeatRuns.wakeupRequestId, deferredWakeId));
  expect(promotedRuns).toHaveLength(1);
  const wake = await wakeRow(deferredWakeId);
  expect(wake).toMatchObject({
    status: "completed", reason: "issue_execution_promoted", runId: promotedRuns[0]!.id,
  });
  await vi.waitFor(async () => {
    expect(await issueSnapshot(world.issueId)).toMatchObject({
      status: "in_review", executionRunId: null, checkoutRunId: null,
    });
  }, { timeout: 20_000, interval: 50 });
  await waitForHeartbeatExecutionsToDrain(db, 20_000);
}, 60_000);
