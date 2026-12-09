import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { reconcileDueWorkflowStepRetries } from "../services/workflow/retry-reconciler.js";
import { markRetryDispatching } from "../services/workflow/retry-dispatch-state.js";
import { dispatchSourceIssueNativeResume } from "../services/workflow/source-issue-native-resume.js";
import { hasPendingWorkflowRetryAuthority } from "../services/workflow/workflow-retry-in-flight.js";
import {
  isOrphanedDispatchingRetry,
  ORPHAN_DISPATCHING_GRACE_MS,
  revertDispatchingRetryToWaiting,
} from "../services/workflow/retry-metadata.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const past = new Date(Date.now() - 60_000).toISOString();
const retryMeta = (state: "waiting" | "dispatching") => ({
  state, retryNumber: 1, maxRetries: 2, nextEligibleAt: past,
  sourceRequestId: "req-old", sourceCompletedAt: past, lastErrorSummary: "boom",
});

describe("dispatching orphan pure helpers and fail-closed authority", () => {
  it("reverts only valid dispatching retry metadata, preserving retryNumber/maxRetries", () => {
    const now = new Date("2026-02-01T00:00:00.000Z");
    const reverted = revertDispatchingRetryToWaiting({ keep: true, workflowRetryDispatchingAt: now.toISOString(), workflowRetry: retryMeta("dispatching") }, now);
    expect(reverted).toMatchObject({ keep: true, workflowRetry: { state: "waiting", retryNumber: 1, maxRetries: 2, nextEligibleAt: now.toISOString() } });
    expect(reverted).not.toHaveProperty("workflowRetryDispatchingAt");
    expect(revertDispatchingRetryToWaiting({ workflowRetry: retryMeta("waiting") }, now)).toBeNull();
    expect(revertDispatchingRetryToWaiting({ workflowRetry: { bad: true } }, now)).toBeNull();
  });

  it("uses durable timestamps in priority order and fails closed without one", () => {
    const now = new Date();
    const old = new Date(now.getTime() - ORPHAN_DISPATCHING_GRACE_MS - 1);
    const fresh = new Date(now.getTime() - 1_000);
    const metadata = { workflowRetry: retryMeta("dispatching") };
    const keyed = { ...metadata, workflowRetryDispatchingAt: old.toISOString() };
    expect(isOrphanedDispatchingRetry({ metadata: keyed, lastDispatchAcceptedAt: fresh }, now)).toBe(true);
    expect(isOrphanedDispatchingRetry({ metadata, lastDispatchAcceptedAt: fresh, latestWakeCreatedAt: old }, now)).toBe(false);
    expect(isOrphanedDispatchingRetry({ metadata, lastDispatchAcceptedAt: null, latestWakeCreatedAt: old }, now)).toBe(true);
    expect(isOrphanedDispatchingRetry({ metadata, lastDispatchAcceptedAt: null, latestWakeCreatedAt: null }, now)).toBe(false);
    expect(isOrphanedDispatchingRetry({ metadata: { ...metadata, workflowRetryDispatchingAt: "bad" }, lastDispatchAcceptedAt: null }, now)).toBe(false);
  });

  it("authority is false for absent/null retry keys and fail-closed true for malformed keys", () => {
    const base = { status: "pending", metadata: {} } as Parameters<typeof hasPendingWorkflowRetryAuthority>[0];
    expect(hasPendingWorkflowRetryAuthority(base)).toBe(false);
    expect(hasPendingWorkflowRetryAuthority({ ...base, metadata: { workflowRetry: null } })).toBe(false);
    expect(hasPendingWorkflowRetryAuthority({ ...base, metadata: { workflowRetry: undefined } })).toBe(false);
    expect(hasPendingWorkflowRetryAuthority({ ...base, metadata: { workflowRetry: retryMeta("waiting") } })).toBe(true);
    expect(hasPendingWorkflowRetryAuthority({ ...base, metadata: { workflowRetry: { state: "waiting" } } })).toBe(true);
    expect(hasPendingWorkflowRetryAuthority({ ...base, status: "completed", metadata: { workflowRetry: retryMeta("waiting") } })).toBe(false);
  });
});

describeEmbeddedPostgres("workflow retry dispatching orphan reconciliation", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dispatching-orphan-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });
  beforeEach(async () => {
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(workflowStepRuns);
    await db.delete(issues);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(agents);
    await db.delete(companies);
  });

  async function seedCompanyAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Orphan Co", issuePrefix: `OC${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, agentId };
  }

  async function seedRetryStep(opts: { acceptedAt: Date | null; metadata?: Record<string, unknown>; stepsJson?: unknown[] }) {
    const { companyId, agentId } = await seedCompanyAgent();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: opts.stepsJson ?? [] });
    await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, triggeredBy: "system", status: "running", startedAt: new Date() });
    const [issue] = await db.insert(issues).values({ companyId, title: "retry issue", status: "blocked", assigneeAgentId: agentId }).returning({ id: issues.id });
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: "orphan-step", issueId: issue.id, status: "pending", retryCount: 1,
      executionGeneration: 1, metadata: opts.metadata ?? { workflowRetry: retryMeta("dispatching") },
      lastDispatchAcceptedAt: opts.acceptedAt,
    });
    return { companyId, agentId, workflowRunId, stepRunId, issueId: issue.id };
  }

  async function deadCoalescedWake(seeded: Awaited<ReturnType<typeof seedRetryStep>>, createdAt = new Date()) {
    const base = { companyId: seeded.companyId, agentId: seeded.agentId, issueId: seeded.issueId, workflowStepRunId: seeded.stepRunId };
    const [dead] = await db.insert(heartbeatRuns).values({ ...base, status: "failed", invocationSource: "test" }).returning({ id: heartbeatRuns.id });
    await db.insert(agentWakeupRequests).values({
      ...base, source: "test", status: "coalesced", runId: dead.id, workflowRunId: seeded.workflowRunId,
      requestKind: "workflow_resume", createdAt, finishedAt: createdAt,
    });
  }

  async function readStep(stepRunId: string) {
    const [row] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, stepRunId));
    return row;
  }
  async function orphanAuditCount(stepRunId: string) {
    const rows = await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.workflowStepRunId, stepRunId),
      eq(workflowTransitionEvents.eventType, "workflow_retry_dispatching_orphan_reverted"),
    ));
    return rows.length;
  }

  it("reverts an orphaned dispatching retry once, records audit idempotently, and keeps retryCount unchanged", async () => {
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 1_000);
    const seeded = await seedRetryStep({ acceptedAt: old });
    await reconcileDueWorkflowStepRetries(db, new Date());
    await reconcileDueWorkflowStepRetries(db, new Date());
    const step = await readStep(seeded.stepRunId);
    const retry = (step?.metadata as Record<string, any>).workflowRetry;
    expect(retry).toMatchObject({ state: "waiting", retryNumber: 1, maxRetries: 2 });
    expect(step?.retryCount).toBe(1);
    expect(await orphanAuditCount(seeded.stepRunId)).toBe(1);
  });

  it("real markRetryDispatching records durable timestamp and orphan revert clears it", async () => {
    const seeded = await seedRetryStep({ acceptedAt: null, metadata: { workflowRetry: retryMeta("waiting") } });
    expect(await markRetryDispatching(db, { stepRunId: seeded.stepRunId, workflowRunId: seeded.workflowRunId, expectedRetryNumber: 1, observedRetryCount: 1, requiredStatus: "pending" })).toBe(true);
    const marked = await readStep(seeded.stepRunId);
    const markedMeta = marked?.metadata as Record<string, any>;
    expect(marked?.lastDispatchAcceptedAt).toBeNull();
    expect(markedMeta.workflowRetry.state).toBe("dispatching");
    expect(typeof markedMeta.workflowRetryDispatchingAt).toBe("string");
    await deadCoalescedWake(seeded);
    const afterGrace = new Date(new Date(markedMeta.workflowRetryDispatchingAt).getTime() + ORPHAN_DISPATCHING_GRACE_MS + 1_000);
    await reconcileDueWorkflowStepRetries(db, afterGrace);
    const step = await readStep(seeded.stepRunId);
    const meta = step?.metadata as Record<string, any>;
    expect(meta.workflowRetry.state).toBe("waiting");
    expect(meta.workflowRetryDispatchingAt).toBeUndefined();
    expect(step?.lastDispatchAcceptedAt).toBeNull();
  });

  it("legacy dispatching rows use latest wake createdAt when no newer durable timestamp exists", async () => {
    const seeded = await seedRetryStep({ acceptedAt: null });
    await deadCoalescedWake(seeded, new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 10_000));
    await reconcileDueWorkflowStepRetries(db, new Date());
    const meta = (await readStep(seeded.stepRunId))?.metadata as Record<string, any>;
    expect(meta.workflowRetry.state).toBe("waiting");
    expect(meta.workflowRetryDispatchingAt).toBeUndefined();
  });

  it("active heartbeat for the same agent on a different issue does not block orphan revert", async () => {
    const seeded = await seedRetryStep({ acceptedAt: null });
    await deadCoalescedWake(seeded, new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 10_000));
    const [other] = await db.insert(issues).values({ companyId: seeded.companyId, title: "other issue", status: "in_progress", assigneeAgentId: seeded.agentId }).returning({ id: issues.id });
    await db.insert(heartbeatRuns).values({ companyId: seeded.companyId, agentId: seeded.agentId, issueId: other.id, status: "running", invocationSource: "test" });
    await reconcileDueWorkflowStepRetries(db, new Date());
    expect(((await readStep(seeded.stepRunId))?.metadata as Record<string, any>).workflowRetry.state).toBe("waiting");
  });

  it("does not revert within grace, without a durable timestamp, or while a live heartbeat exists", async () => {
    const fresh = await seedRetryStep({ acceptedAt: new Date(Date.now() - 1_000) });
    const missing = await seedRetryStep({ acceptedAt: null });
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 1_000);
    const live = await seedRetryStep({ acceptedAt: old });
    await db.insert(heartbeatRuns).values({ companyId: live.companyId, agentId: live.agentId, workflowStepRunId: live.stepRunId, status: "running", invocationSource: "test" });
    await reconcileDueWorkflowStepRetries(db, new Date());
    for (const seeded of [fresh, missing, live]) {
      const retry = ((await readStep(seeded.stepRunId))?.metadata as Record<string, any>).workflowRetry;
      expect(retry.state).toBe("dispatching");
      expect(await orphanAuditCount(seeded.stepRunId)).toBe(0);
    }
  });

  it("fresh null-run coalesced wake blocks, while stale null-run coalesced wake does not", async () => {
    const old = new Date(Date.now() - ORPHAN_DISPATCHING_GRACE_MS - 1_000);
    const blocked = await seedRetryStep({ acceptedAt: old });
    await db.insert(agentWakeupRequests).values({
      companyId: blocked.companyId, agentId: blocked.agentId, source: "test", status: "coalesced", runId: null,
      workflowStepRunId: blocked.stepRunId, workflowRunId: blocked.workflowRunId, requestKind: "workflow_resume",
      createdAt: new Date(), finishedAt: new Date(),
    });
    await reconcileDueWorkflowStepRetries(db, new Date());
    expect(((await readStep(blocked.stepRunId))?.metadata as Record<string, any>).workflowRetry.state).toBe("dispatching");

    const free = await seedRetryStep({ acceptedAt: old });
    await db.insert(agentWakeupRequests).values({
      companyId: free.companyId, agentId: free.agentId, source: "test", status: "coalesced", runId: null,
      workflowStepRunId: free.stepRunId, workflowRunId: free.workflowRunId, requestKind: "workflow_resume",
      createdAt: new Date(Date.now() - 16 * 60_000), finishedAt: new Date(Date.now() - 16 * 60_000),
    });
    await reconcileDueWorkflowStepRetries(db, new Date());
    expect(((await readStep(free.stepRunId))?.metadata as Record<string, any>).workflowRetry.state).toBe("waiting");
  });

  it("stale coalesced wakeups do not suppress native resume, while live linked and fresh null-run wakeups do", async () => {
    async function nativeFixture() {
      const { companyId, agentId } = await seedCompanyAgent();
      const workflowId = randomUUID();
      const workflowRunId = randomUUID();
      const stepRunId = randomUUID();
      await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: [{ id: "src", name: "Source", agentId, dependencies: [] }] });
      await db.insert(workflowRuns).values({ id: workflowRunId, workflowId, companyId, triggeredBy: "system", status: "running", startedAt: new Date() });
      const [issue] = await db.insert(issues).values({ companyId, title: "source", status: "blocked", assigneeAgentId: agentId }).returning({ id: issues.id });
      await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "src", issueId: issue.id, status: "running", startedAt: new Date() });
      return { companyId, agentId, workflowRunId, stepRunId, issueId: issue.id };
    }
    async function dispatchWithWake(f: Awaited<ReturnType<typeof nativeFixture>>, wake: Partial<typeof agentWakeupRequests.$inferInsert>) {
      await db.insert(agentWakeupRequests).values({
        companyId: f.companyId, agentId: f.agentId, source: "test", status: "coalesced", issueId: f.issueId,
        workflowRunId: f.workflowRunId, workflowStepRunId: f.stepRunId, requestKind: "workflow_resume", ...wake,
      });
      const wakeFn = vi.fn(async (args: any) => {
        await args.db.insert(agentWakeupRequests).values({
          companyId: f.companyId, agentId: f.agentId, source: "test", status: "queued", issueId: args.issueId,
          workflowRunId: args.run.id, workflowStepRunId: args.stepRunId, requestKind: "workflow_resume",
          payload: { workflowRunId: args.run.id, workflowStepRunId: args.stepRunId },
        });
        return true;
      });
      return dispatchSourceIssueNativeResume(db, { companyId: f.companyId, issueId: f.issueId, allowBlockedIssue: true, wakeFn: wakeFn as never });
    }

    const stale = await nativeFixture();
    const [terminalRun] = await db.insert(heartbeatRuns).values({ companyId: stale.companyId, agentId: stale.agentId, issueId: stale.issueId, workflowStepRunId: stale.stepRunId, status: "failed", invocationSource: "test" }).returning({ id: heartbeatRuns.id });
    expect((await dispatchWithWake(stale, { runId: terminalRun.id })).kind).toBe("dispatched");
    await db.delete(agentWakeupRequests);

    const freshNull = await nativeFixture();
    expect((await dispatchWithWake(freshNull, { runId: null, createdAt: new Date() })).kind).toBe("already_in_flight");
    await db.delete(agentWakeupRequests);

    const oldNull = await nativeFixture();
    expect((await dispatchWithWake(oldNull, { runId: null, createdAt: new Date(Date.now() - 16 * 60_000) })).kind).toBe("dispatched");
    await db.delete(agentWakeupRequests);

    const liveLinked = await nativeFixture();
    const [liveRun] = await db.insert(heartbeatRuns).values({ companyId: liveLinked.companyId, agentId: liveLinked.agentId, issueId: liveLinked.issueId, workflowStepRunId: liveLinked.stepRunId, status: "running", invocationSource: "test" }).returning({ id: heartbeatRuns.id });
    expect((await dispatchWithWake(liveLinked, { runId: liveRun.id })).kind).toBe("already_in_flight");
  });
});
