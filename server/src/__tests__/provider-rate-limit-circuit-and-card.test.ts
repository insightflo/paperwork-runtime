import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperwork/db";
import {
  createProviderPacingTracker,
  globalProviderPacingTracker,
  providerPacingKeyToString,
} from "../services/heartbeat-provider-pacing-tracker.js";
import {
  providerQuotaOutageRequestKey,
} from "../services/missions/dead-target-card-context.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const key = { adapterType: "codex_local", provider: "zhipu", model: "glm-4.6" };
const providerKey = providerPacingKeyToString(key);
const resetAtMs = Date.UTC(2026, 11, 23, 5, 48, 5);
const t0Ms = resetAtMs - 60 * 60_000;
const resetIso = new Date(resetAtMs).toISOString();
// [provider-reset-timezone stage 1] 같은 instant 에 명시적 Z 를 초 뒤에 붙인다 — resetAtMs·모든 assertion 불변.
const rateLimitError = "429 provider_rate_limited: Weekly Limit Exhausted. Your limit will reset at 2026-12-23 05:48:05Z";
const target = { agentId: "agent-a", configuredSlots: 4, key };

function recordResettingRateLimit(tracker: ReturnType<typeof createProviderPacingTracker>) {
  tracker.recordAdapterFailure(key, {
    errorCode: "provider_rate_limited",
    errorMessage: rateLimitError,
  }, t0Ms);
}

describe("provider reset-timestamp quota circuit", () => {
  it("(a) parses the 429 reset timestamp, trips until resetAt, and blocks same-provider dispatch calls", () => {
    const tracker = createProviderPacingTracker();
    let dispatchCalls = 0;
    recordResettingRateLimit(tracker);

    const circuit = tracker.getQuotaCircuit(key, t0Ms + 1);
    expect(circuit).toMatchObject({ providerKey, resetAtMs, reason: "provider_rate_limited" });
    expect(circuit?.retryAfterMs).toBe(resetAtMs - (t0Ms + 1));
    expect(tracker.evaluate(target, t0Ms + 1_000)).toMatchObject({
      effectiveSlots: 0,
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: resetAtMs - (t0Ms + 1_000),
    });

    if (tracker.canClaimRun(target, t0Ms + 1_000)) dispatchCalls += 1;
    expect(dispatchCalls).toBe(0);
    expect(tracker.canClaimRun(target, resetAtMs)).toBe(true);
  });

  it("(b) clearProviderCircuit is the operator override and immediately re-enables dispatch", () => {
    const tracker = createProviderPacingTracker();
    recordResettingRateLimit(tracker);
    expect(tracker.canClaimRun(target, t0Ms + 1_000)).toBe(false);

    tracker.clearProviderCircuit(key);

    expect(tracker.getQuotaCircuit(key, t0Ms + 1_000)).toBeNull();
    expect(tracker.canClaimRun(target, t0Ms + 1_000)).toBe(true);
  });

  // [provider-reset-timezone e] 라이브 zone-less 5시간 리셋 텍스트(z.ai)는 UTC+08:00 로 읽는다:
  //   08:32 UTC 거절 → 회로는 09:10:38 UTC 에 열리고, 그 후 메인 모델 실행이 다시 클레임된다.
  it("(e) reads the live zone-less 5-hour reset text as UTC+08:00: circuit opens at 09:10:38 UTC and a main-model run can claim again after it", () => {
    const tracker = createProviderPacingTracker();
    const refusedAtMs = Date.UTC(2026, 11, 24, 8, 32, 0);
    const zonelessResetAtMs = Date.UTC(2026, 11, 24, 9, 10, 38);
    tracker.recordAdapterFailure(key, {
      errorCode: "provider_rate_limited",
      errorMessage: "429: Usage limit reached for 5 hour. Your limit will reset at 2026-12-24 17:10:38",
    }, refusedAtMs);

    const circuit = tracker.getQuotaCircuit(key, refusedAtMs + 1);
    expect(circuit).toMatchObject({ providerKey, resetAtMs: zonelessResetAtMs, reason: "provider_rate_limited" });
    expect(circuit?.retryAfterMs).toBe(zonelessResetAtMs - (refusedAtMs + 1));
    expect(tracker.evaluate(target, refusedAtMs + 1_000)).toMatchObject({
      effectiveSlots: 0,
      canDispatchNow: false,
      reason: "cooldown_active",
      retryAfterMs: zonelessResetAtMs - (refusedAtMs + 1_000),
    });
    expect(tracker.canClaimRun(target, zonelessResetAtMs - 1)).toBe(false);
    expect(tracker.canClaimRun(target, zonelessResetAtMs)).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip provider quota outage card contract: ${support.reason ?? "unsupported"}`);

type Db = ReturnType<typeof createDb>;

async function seedMission(db: Db) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const workerAgentId = randomUUID();
  const missionId = randomUUID();
  const sourceIssueId = randomUUID();
  const ownerActionIssueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Provider Quota Co", status: "active" });
  await db.insert(agents).values([
    { id: ownerAgentId, companyId, name: "Mission Owner", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    { id: workerAgentId, companyId, name: "Worker", role: "writer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
  ]);
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "Provider quota mission", status: "active" });
  await db.insert(issues).values([
    { id: sourceIssueId, companyId, missionId, title: "Terminal provider-backed source", status: "done", assigneeAgentId: workerAgentId, originKind: "workflow_execution" },
    { id: ownerActionIssueId, companyId, missionId, title: "Retry terminal source", status: "blocked", assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceIssueId },
  ]);
  return { companyId, ownerAgentId, workerAgentId, missionId, sourceIssueId, ownerActionIssueId };
}

describeEP("provider quota outage card contract (PostgreSQL)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("provider-quota-circuit-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    globalProviderPacingTracker.clear();
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(issueComments);
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRuns);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    globalProviderPacingTracker.clear();
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("(c) suppresses per-mission dead-target cards and creates one idempotent company×provider outage card", async () => {
    const base = await seedMission(db);
    globalProviderPacingTracker.recordAdapterFailure(key, {
      errorCode: "provider_rate_limited",
      errorMessage: rateLimitError,
    }, t0Ms);

    const input = {
      companyId: base.companyId,
      missionId: base.missionId,
      ownerAgentId: base.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: base.ownerActionIssueId, status: "blocked", title: "Retry terminal source", identifier: null }],
      ownerActionIssueId: base.ownerActionIssueId,
      sourceIssueId: base.sourceIssueId,
      now: new Date(t0Ms),
      reason: `dead target after provider failure\n${rateLimitError}`,
      evidence: rateLimitError,
    };
    const first = await ensureDeadTargetHumanEscalation(db, input);
    expect(first).toEqual({ ensured: true, reason: "provider-outage-card-created" });
    const second = await ensureDeadTargetHumanEscalation(db, input);
    expect(second).toEqual({ ensured: true, reason: "provider-outage-card-exists" });

    const perMissionCards = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, base.companyId), eq(operatorDecisions.sourceType, "mission_owner_human_input")));
    expect(perMissionCards).toHaveLength(0);
    const deadTargetEvents = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, base.companyId), eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation")));
    expect(deadTargetEvents).toHaveLength(0);

    const outageCards = await db.select().from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, base.companyId), eq(operatorDecisions.sourceType, "provider_quota_outage")));
    expect(outageCards).toHaveLength(1);
    const card = outageCards[0]!;
    expect(card.requestKey).toBe(providerQuotaOutageRequestKey(providerKey, resetAtMs));
    expect(card.title).toContain(resetIso);
    expect(card.description).toContain(resetIso);
    expect(card.description).toContain("affected missions observed: 1");
    expect(card.sourceContext).toMatchObject({ rootCause: "provider_quota_exhausted" });
    const definition = card.definition as { options: Array<{ id: string; recommended?: boolean }> };
    expect(definition.options.map((option) => option.id)).toEqual(["hold", "replan-mission", "cancel-mission"]);
    expect(definition.options.find((option) => option.id === "hold")?.recommended).toBe(true);
  });

  it("(d) reads a resultJson-only 429 reset body and suppresses a dead-target card without reset text", async () => {
    const base = await seedMission(db);
    globalProviderPacingTracker.recordAdapterFailure(key, {
      errorCode: "provider_rate_limited",
      errorMessage: "provider adapter failed",
      errorMeta: { stderr: "" },
      resultJson: { stderr: rateLimitError },
    }, t0Ms);
    expect(globalProviderPacingTracker.getQuotaCircuit(key, t0Ms + 1)).toMatchObject({ providerKey, resetAtMs });
    expect(globalProviderPacingTracker.getQuotaCircuit({ provider: key.provider, model: key.model }, t0Ms + 1)).not.toBeNull();

    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    const stepRunId = randomUUID();
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId: base.companyId, name: "Provider quota flow", stepsJson: [],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId, companyId: base.companyId, missionId: base.missionId,
      status: "failed", triggeredBy: "test", createdAt: new Date(t0Ms),
    });
    await db.insert(workflowStepRuns).values({
      id: stepRunId, workflowRunId, stepId: "execute", issueId: base.sourceIssueId,
      status: "failed", lastDispatchErrorSummary: "adapter exited before completion",
    });
    await db.insert(heartbeatRuns).values({
      companyId: base.companyId, agentId: base.workerAgentId, issueId: base.sourceIssueId,
      status: "failed", workflowStepRunId: stepRunId, createdAt: new Date(t0Ms),
      contextSnapshot: { fallbackAdapterType: key.adapterType, fallbackProvider: key.provider, fallbackModel: key.model },
    });

    const result = await ensureDeadTargetHumanEscalation(db, {
      companyId: base.companyId,
      missionId: base.missionId,
      ownerAgentId: base.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: base.ownerActionIssueId, status: "blocked", title: "Retry terminal source", identifier: null }],
      ownerActionIssueId: base.ownerActionIssueId,
      sourceIssueId: base.sourceIssueId,
      now: new Date(t0Ms),
      reason: "dead target after provider failure",
      evidence: "adapter exited before completion",
    });
    expect(result).toEqual({ ensured: true, reason: "provider-outage-card-created" });

    const perMissionCards = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, base.companyId), eq(operatorDecisions.sourceType, "mission_owner_human_input")));
    expect(perMissionCards).toHaveLength(0);
    const deadTargetEvents = await db.select({ id: workflowTransitionEvents.id }).from(workflowTransitionEvents)
      .where(and(eq(workflowTransitionEvents.companyId, base.companyId), eq(workflowTransitionEvents.eventType, "mission_owner_dead_target_escalation")));
    expect(deadTargetEvents).toHaveLength(0);
    const outageCards = await db.select({ id: operatorDecisions.id, requestKey: operatorDecisions.requestKey }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, base.companyId), eq(operatorDecisions.sourceType, "provider_quota_outage")));
    expect(outageCards).toHaveLength(1);
    expect(outageCards[0]?.requestKey).toBe(providerQuotaOutageRequestKey(providerKey, resetAtMs));
  });

  // [provider-reset-timezone e] 라이브 zone-less 리셋 텍스트(z.ai)로 만든 카드는 UTC+08:00 해석 instant
  //   (09:10:38 UTC) 를 requestKey 와 표시 문구에 그대로 쓴다 — 8시간 늦은 카드가 아니다.
  it("(e) keys and shows the outage card on the UTC+08:00 reading of the live zone-less reset text", async () => {
    const base = await seedMission(db);
    const refusedAtMs = Date.UTC(2026, 11, 24, 8, 32, 0);
    const zonelessResetAtMs = Date.UTC(2026, 11, 24, 9, 10, 38);
    const zonelessResetIso = new Date(zonelessResetAtMs).toISOString();
    const zonelessError = "429: Usage limit reached for 5 hour. Your limit will reset at 2026-12-24 17:10:38";
    globalProviderPacingTracker.recordAdapterFailure(key, {
      errorCode: "provider_rate_limited",
      errorMessage: zonelessError,
    }, refusedAtMs);

    const input = {
      companyId: base.companyId,
      missionId: base.missionId,
      ownerAgentId: base.ownerAgentId,
      loopKey: "retry_source_issue",
      anchors: [{ id: base.ownerActionIssueId, status: "blocked", title: "Retry terminal source", identifier: null }],
      ownerActionIssueId: base.ownerActionIssueId,
      sourceIssueId: base.sourceIssueId,
      now: new Date(refusedAtMs),
      reason: `dead target after provider failure\n${zonelessError}`,
      evidence: zonelessError,
    };
    const first = await ensureDeadTargetHumanEscalation(db, input);
    expect(first).toEqual({ ensured: true, reason: "provider-outage-card-created" });
    const second = await ensureDeadTargetHumanEscalation(db, input);
    expect(second).toEqual({ ensured: true, reason: "provider-outage-card-exists" });

    const outageCards = await db.select().from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, base.companyId), eq(operatorDecisions.sourceType, "provider_quota_outage")));
    expect(outageCards).toHaveLength(1);
    const card = outageCards[0]!;
    expect(card.requestKey).toBe(providerQuotaOutageRequestKey(providerKey, zonelessResetAtMs));
    expect(card.title).toContain(zonelessResetIso);
    expect(card.description).toContain(zonelessResetIso);
  });
});
