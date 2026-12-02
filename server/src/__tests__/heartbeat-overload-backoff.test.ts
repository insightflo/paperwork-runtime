import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, heartbeatRuns, issues, missions } from "@paperclipai/db";
import {
  buildProviderBackoffContract,
  classifyTransientProviderError,
  computeOverloadCooldownSec,
  isPermanentProviderFailureError,
  isTransientServerOverloadError,
  PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS,
  providerBackoffClaimGate,
  readProviderBackoffContract,
  resolveOverloadFailureHandling,
  shouldEscalateToHumanOnFailure,
} from "../services/heartbeat-overload-backoff.js";
import { isQueuedRunStaleForRecovery } from "../services/heartbeat-queued-stale-recovery.js";
import { evaluateHumanCardAdmission } from "../services/missions/human-card-admission.js";
import { classifyTerminalMissionContinuation } from "../services/missions/terminal-mission-human-operator-alert.js";
import { successfulAdapterResult, waitForRunTerminal } from "./heartbeat-raw-provider-session-rotation.helpers.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));
import { heartbeatService } from "../services/heartbeat.ts";

describe("provider transient classification", () => {
  it("accepts bare/status congestion signals after the permanent denylist", () => {
    for (const [text, errorClass] of [
      ["HTTP 503 busy", "overloaded"], ["503 Service Unavailable", "overloaded"], ["429", "rate_limit"],
      ["rate-limit", "rate_limit"], ["rate_limit", "rate_limit"], ["too many requests", "rate_limit"],
      ["provider_throttle", "rate_limit"], ["overloaded", "overloaded"], ["service unavailable", "overloaded"],
      ["server busy", "overloaded"], ["busy", "overloaded"], ["gateway responded 529", "overloaded"],
    ] as const) expect(classifyTransientProviderError(text)).toBe(errorClass);
  });

  it("rejects permanent failures, unknown failures, and embedded digits", () => {
    for (const text of [
      "HTTP 401 unauthorized", "HTTP 403 forbidden", "invalid api key", "authentication failed",
      "model not found", "invalid config", "missing config", "insufficient quota", "quota exceeded",
      "spawn glm ENOENT", "ECONNRESET while reading stdout", "exit code 1", "log reached 14293 bytes", "model glm-529x",
    ]) expect(isTransientServerOverloadError(text)).toBe(false);
    expect(isTransientServerOverloadError(null)).toBe(false);
  });

  it("never classifies common auth failure forms as transient even when congestion signals are present", () => {
    for (const text of [
      "429 authentication_error", "authentication required; 429", "503 authorization_error", "unauthenticated",
      "429 invalid_api_key", "429 invalid_grant", "503 permission_denied", "503 access_denied", "429 forbidden",
    ]) {
      expect(isPermanentProviderFailureError(text)).toBe(true);
      expect(classifyTransientProviderError(text)).toBeNull();
      expect(isTransientServerOverloadError(text)).toBe(false);
    }
  });

  it("keeps typed non-retryable and structured permanent failures supreme even when text contains 429/503", () => {
    for (const errorCode of ["per_call_time_fuse_exceeded", "turn_budget_continuation_would_rotate", "turn_budget_continuation_checkpoint_invalid"]) {
      expect(resolveOverloadFailureHandling({ errorText: "429 and 503 overloaded", errorCode }).isOverload).toBe(false);
    }
    for (const errorCode of ["claude_auth_required", "codex_auth_401", "invalid_api_key", "model_not_found", "insufficient_quota"]) {
      expect(resolveOverloadFailureHandling({ errorText: "429 and 503 overloaded", errorCode }).isOverload).toBe(false);
    }
    expect(resolveOverloadFailureHandling({ errorText: null, errorCode: "429" })).toMatchObject({ isOverload: true, errorClass: "rate_limit" });
  });
});

describe("provider backoff schedule and failure resolution", () => {
  it("uses exactly 2m,5m,10m,20m,20m,20m for retry attempts 1..6", () => {
    expect([1, 2, 3, 4, 5, 6].map(computeOverloadCooldownSec)).toEqual([120, 300, 600, 1200, 1200, 1200]);
    expect(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS).toBe(6);
  });

  it("schedules attempts through 6 and escalates ordinary settlement when retry 6 has failed", () => {
    const sixth = resolveOverloadFailureHandling({ errorText: "HTTP 503 busy", processLossRetryCount: 5 });
    expect(sixth).toMatchObject({ isOverload: true, retryQueued: true, attempt: 6, cooldownSec: 1200, escalateToHuman: false });
    const exhausted = resolveOverloadFailureHandling({ errorText: "HTTP 503 busy", processLossRetryCount: 6 });
    expect(exhausted).toMatchObject({ isOverload: true, retryQueued: false, attempt: 7, cooldownSec: 0, escalateToHuman: true });
    expect(shouldEscalateToHumanOnFailure({ isOverload: true, retriesExhausted: false })).toBe(false);
    expect(shouldEscalateToHumanOnFailure({ isOverload: true, retriesExhausted: true })).toBe(true);
    expect(shouldEscalateToHumanOnFailure({ isOverload: false })).toBe(true);
  });
});

describe("provider backoff durable contract", () => {
  const parentRunId = randomUUID();
  const now = new Date("2026-01-02T03:04:05.000Z");
  const contract = buildProviderBackoffContract({ parentRunId, attempt: 1, errorClass: "overloaded", now });
  const snapshot = { providerBackoff: contract };

  it("round-trips a machine-written contract with exact notBefore", () => {
    expect(contract).toMatchObject({ schemaVersion: 1, kind: "provider_transient_retry", attempt: 1, maxAttempts: 6, errorClass: "overloaded", parentRunId });
    expect(contract.notBefore).toBe("2026-01-02T03:06:05.000Z");
    expect(readProviderBackoffContract(snapshot, parentRunId)).toEqual({ kind: "valid", contract });
  });

  it("rejects missing fields, wrong schema, mismatched parent, malformed dates, and out-of-range attempts", () => {
    const variants: unknown[] = [
      { ...contract, schemaVersion: 2 }, { ...contract, parentRunId: randomUUID() }, { ...contract, parentRunId: "parent" }, { ...contract, notBefore: "tomorrow" },
      { ...contract, attempt: 0 }, { ...contract, attempt: 7 }, { ...contract, maxAttempts: 5 },
      { ...contract, errorClass: "unknown" }, { ...contract, extra: true }, { ...contract, kind: "other" },
      (({ parentRunId: _omit, ...rest }) => rest)(contract),
    ];
    for (const providerBackoff of variants) expect(readProviderBackoffContract({ providerBackoff }, parentRunId).kind).toBe("invalid");
  });

  it("rejects impossible UTC calendar dates instead of accepting normalized Date.parse output", () => {
    const impossible = { ...contract, notBefore: "2026-02-31T00:00:00Z" };
    expect(readProviderBackoffContract({ providerBackoff: impossible }, parentRunId).kind).toBe("invalid");
    const validLeapDay = { ...contract, notBefore: "2024-02-29T00:00:00Z" };
    expect(readProviderBackoffContract({ providerBackoff: validLeapDay }, parentRunId).kind).toBe("valid");
  });

  it("gates claims as wait before notBefore, due at/after it, absent ordinarily, and invalid when corrupt", () => {
    expect(providerBackoffClaimGate(snapshot, new Date("2026-01-02T03:06:04.999Z"), parentRunId)).toBe("wait");
    expect(providerBackoffClaimGate(snapshot, new Date("2026-01-02T03:06:05.000Z"), parentRunId)).toBe("due");
    expect(providerBackoffClaimGate({}, now)).toBe("absent");
    expect(providerBackoffClaimGate({ providerBackoff: { bad: true } }, now)).toBe("invalid");
  });
});

describe("stale queued recovery backoff clock", () => {
  const parentRunId = randomUUID();
  const base = new Date("2026-01-02T00:00:00.000Z");
  const contract = buildProviderBackoffContract({ parentRunId, attempt: 4, errorClass: "overloaded", now: base });
  const row = { createdAt: base, updatedAt: base, contextSnapshot: { providerBackoff: contract }, retryOfRunId: parentRunId };
  const dueMs = Date.parse(contract.notBefore);

  it("does not treat a valid future backoff as stale before notBefore plus threshold", () => {
    expect(contract.notBefore).toBe("2026-01-02T00:20:00.000Z");
    expect(isQueuedRunStaleForRecovery(row, 60_000, dueMs - 1)).toBe(false);
    expect(isQueuedRunStaleForRecovery(row, 60_000, dueMs + 59_999)).toBe(false);
    expect(isQueuedRunStaleForRecovery(row, 60_000, dueMs + 60_000)).toBe(true);
  });

  it("falls back to ordinary created/updated aging for malformed contracts", () => {
    const malformed = { ...row, contextSnapshot: { providerBackoff: { ...contract, attempt: 99 } } };
    expect(isQueuedRunStaleForRecovery(malformed, 60_000, base.getTime() + 59_999)).toBe(false);
    expect(isQueuedRunStaleForRecovery(malformed, 60_000, base.getTime() + 60_000)).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type RunRow = typeof heartbeatRuns.$inferSelect;

async function seedFixture(db: Db) {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), issueId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P0-50", issuePrefix: `P50${companyId.slice(0, 3)}`, requireBoardApprovalForNewAgents: false });
  await db.insert(agents).values({ id: agentId, companyId, name: "P0-50 worker", role: "engineer", status: "active", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "P0-50 mission", status: "active" });
  await db.insert(issues).values({ id: issueId, companyId, missionId, title: "P0-50 issue", status: "todo", assigneeAgentId: agentId, identifier: `P50-${companyId.slice(0, 3)}` });
  return { companyId, agentId, missionId, issueId };
}

async function waitForChildRun(db: Db, parentRunId: string): Promise<RunRow> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [child] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, parentRunId));
    if (child) return child;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for retry child of ${parentRunId}`);
}

async function waitForIssueRelease(db: Db, issueId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    if (issue?.executionRunId == null) return issue;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for issue ${issueId} execution release`);
}

describeEmbeddedPostgres("durable provider overload backoff integration", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-p050-overload-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(() => executeSpy.mockReset());
  afterAll(async () => { await tempDb?.cleanup(); });

  it("creates a durable gated child, suppresses operator cards while live, preserves stale recovery, and stops after six retries", async () => {
    const fixture = await seedFixture(db);
    executeSpy.mockImplementation(async () => ({ ...successfulAdapterResult(), exitCode: 1, errorCode: "adapter_failed", errorMessage: "HTTP 503 busy" }));
    const heartbeat = heartbeatService(db);
    const parent = await heartbeat.invoke(fixture.agentId, "on_demand", { issueId: fixture.issueId, missionId: fixture.missionId, taskKey: `mission:${fixture.missionId}` }, "manual", { actorId: "test", actorType: "system" });
    if (!parent) throw new Error("expected parent run");
    await waitForRunTerminal(heartbeat, parent.id);
    let child = await waitForChildRun(db, parent.id);

    expect(child).toMatchObject({ status: "queued", retryOfRunId: parent.id, processLossRetryCount: 1 });
    const firstRead = readProviderBackoffContract(child.contextSnapshot, parent.id);
    expect(firstRead.kind).toBe("valid");
    if (firstRead.kind !== "valid") throw new Error("expected valid first backoff contract");
    expect(firstRead.contract).toMatchObject({ attempt: 1, maxAttempts: 6, errorClass: "overloaded", parentRunId: parent.id });
    expect(Date.parse(firstRead.contract.notBefore) - child.createdAt.getTime()).toBeGreaterThan(110_000);
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, child.wakeupRequestId!));
    expect(wake).toMatchObject({ runId: child.id, status: "queued", issueId: fixture.issueId });

    await heartbeat.resumeQueuedRuns(fixture.agentId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await heartbeat.getRun(child.id))?.status).toBe("queued");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    const recovery = await heartbeat.reapOrphanedRuns({ queuedStaleThresholdMs: 1 });
    expect(recovery.runIds).not.toContain(child.id);
    expect((await heartbeat.getRun(child.id))?.status).toBe("queued");
    expect(evaluateHumanCardAdmission({ id: parent.id, status: "failed", errorCode: "adapter_failed", error: "HTTP 503 busy", settledAt: null }).admit).toBe(false);
    expect(classifyTerminalMissionContinuation({
      missionStatus: "active", missionHasActiveHeartbeat: false, missionIssueIds: [fixture.issueId], liveWakeupIssueIds: new Set([fixture.issueId]),
      openOwnerActionRecoveryExists: false, workflowStepRows: [], validationVerdictsByIssueId: undefined,
    })).toEqual({ terminal: false, suppressReason: "live-wakeup-or-accepted-source-resume" });

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const context = structuredClone(child.contextSnapshot ?? {}) as Record<string, unknown>;
      const backoff = context.providerBackoff as Record<string, unknown>;
      context.providerBackoff = { ...backoff, notBefore: new Date(Date.now() - 1_000).toISOString() };
      await db.update(heartbeatRuns).set({ contextSnapshot: context }).where(eq(heartbeatRuns.id, child.id));
      await heartbeat.resumeQueuedRuns(fixture.agentId);
      const terminal = await waitForRunTerminal(heartbeat, child.id);
      expect(terminal.status).toBe("failed");
      if (attempt < 6) {
        const next = await waitForChildRun(db, child.id);
        expect(next.processLossRetryCount).toBe(attempt + 1);
        child = next;
      } else {
        await waitForIssueRelease(db, fixture.issueId);
        expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.retryOfRunId, child.id))).toHaveLength(0);
      }
    }
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, fixture.agentId))).toHaveLength(7);
    expect(executeSpy).toHaveBeenCalledTimes(7);
  }, 60_000);
});
