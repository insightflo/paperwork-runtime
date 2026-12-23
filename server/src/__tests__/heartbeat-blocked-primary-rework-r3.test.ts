// [PROVIDER-OUTAGE-FAILOVER rework r3] 게이트/클레임 두 회귀의 계약(CEO 승인 추가 라운드):
// - claimProviderProbe: 만료 unavailable tombstone 이 ordinary limit/failed 기록으로 대체되고 그
//   entry 마저 만료되어 pruneExpired(isBlocked/getSnapshot) 로 삭제된 뒤에도 `!entry` 가 "open" 을
//   내는 회귀. 단일 프로브 보장은 recordSuccess 까지 살아 있어야 하고(pruned 여부와 무관),
//   ordinary 홀드가 살아 있는 동안은 오늘 동작(isBlocked failed + 프로브 1회)을 유지한다.
// - claimQueuedRun: c5_held/root_deferred 로 클레임이 끝나면 run 은 queued 로 남는데(실행되지
//   않음) 프로브 리스를 15분 붙잡던 회귀. "claimed" 가 아닌 모든 결과에서 리스를 반납해 다른
//   run 이 재입장할 수 있게 한다. 가드 결과(c5_held/root_deferred)는 모듈 경계에서
//   partial mock 으로 주입한다(C5/correction 기계 자체는 r3 범위 밖).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { agents, heartbeatRuns } from "@paperwork/db";
import type { Db } from "@paperwork/db";
import { createHeartbeatQueueClaim } from "../services/heartbeat-queue-claim.js";
import { globalProviderPacingTracker } from "../services/heartbeat-provider-pacing-tracker.js";
import { createUsageLimitGate, DEFAULT_PROVIDER_FAILURE_HOLD_MS, DEFAULT_QUOTA_FALLBACK_HOLD_MS, globalUsageLimitGate } from "../services/usage-limit-gate.js";

const { claimGuardMock } = vi.hoisted(() => ({ claimGuardMock: vi.fn() }));
vi.mock("../services/heartbeat-recovery-guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/heartbeat-recovery-guard.js")>();
  return { ...actual, claimQueuedRunWithRecoveryGuard: claimGuardMock };
});

const KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const NOW_MS = 1_000_000;

beforeEach(() => {
  globalUsageLimitGate.clear();
  globalProviderPacingTracker.clear();
});

/** 만료 unavailable tombstone → ordinary failed 대체 → 그 failed 도 만료 상태를 만든다. */
function expiredTombstoneGate() {
  const gate = createUsageLimitGate();
  gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
  const unavailableExpiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
  // 1) 만료 tombstone 위에 ordinary 실패 기록이 얹히고(r2: tombstone 보장 유지)
  gate.recordProviderFailure(KEY, { nowMs: unavailableExpiredAt + 1_000 });
  // 2) 그 ordinary 홀드도 만료한다.
  return { gate, ordinaryExpiredAt: unavailableExpiredAt + 1_000 + DEFAULT_PROVIDER_FAILURE_HOLD_MS };
}

describe("usage-limit gate rework r3: single-probe guarantee survives pruning", () => {
  it("admits exactly one run after pruneExpired deleted the replaced ordinary entry (with prune)", () => {
    const { gate, ordinaryExpiredAt } = expiredTombstoneGate();
    const atMs = ordinaryExpiredAt + 1_000;
    // isBlocked → pruneExpired: 대체된 ordinary entry 는 삭제되지만 tombstone 보장은 남아야 한다.
    expect(gate.isBlocked(KEY, atMs)).toMatchObject({ blocked: false, kind: "ready" });
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: atMs })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: atMs + 1 })).toBe("wait");
  });

  it("same sequence without a prune between still admits exactly one", () => {
    const { gate, ordinaryExpiredAt } = expiredTombstoneGate();
    const atMs = ordinaryExpiredAt + 1_000;
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: atMs })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: atMs + 1 })).toBe("wait");
  });

  it("an ordinary hold still active keeps today's behavior: isBlocked failed and a single probe", () => {
    const gate = createUsageLimitGate();
    gate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: NOW_MS });
    const unavailableExpiredAt = NOW_MS + DEFAULT_QUOTA_FALLBACK_HOLD_MS;
    gate.recordProviderFailure(KEY, { nowMs: unavailableExpiredAt + 1_000 });
    const atMs = unavailableExpiredAt + 2_000; // ordinary hold(now+10min) 살아 있음
    expect(gate.isBlocked(KEY, atMs)).toMatchObject({ blocked: true, kind: "failed" });
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: atMs })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: atMs + 1 })).toBe("wait");
  });

  it("recordSuccess clears the guarantee: both runs are open afterwards", () => {
    const { gate, ordinaryExpiredAt } = expiredTombstoneGate();
    const atMs = ordinaryExpiredAt + 1_000;
    expect(gate.isBlocked(KEY, atMs)).toMatchObject({ blocked: false, kind: "ready" });
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: atMs })).toBe("admitted");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: atMs + 1 })).toBe("wait");
    gate.recordSuccess(KEY);
    expect(gate.claimProviderProbe(KEY, "run-a", { nowMs: atMs + 2_000 })).toBe("open");
    expect(gate.claimProviderProbe(KEY, "run-b", { nowMs: atMs + 2_001 })).toBe("open");
  });
});

type RunRow = typeof heartbeatRuns.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

const agentConfig = { command: "claude", provider: "anthropic", model: "claude-primary-model" };

function agentRow(agentId: string, companyId: string): AgentRow {
  return {
    id: agentId, companyId, name: "r3 runner", role: "engineer", status: "active",
    adapterType: "claude_local", adapterConfig: agentConfig, runtimeConfig: {}, permissions: {},
  } as unknown as AgentRow;
}

function queuedRunRow(runId: string, agentId: string, companyId: string): RunRow {
  return {
    id: runId, companyId, agentId, issueId: null, invocationSource: "assignment", triggerDetail: "system",
    status: "queued", retryOfRunId: null, contextSnapshot: {}, createdAt: new Date(), updatedAt: new Date(),
  } as unknown as RunRow;
}

/** claimQueuedRun 실경로(가드 결과만 모듈 경계 mock)로 c5_held/root_deferred 종결을 만들어 낸다. */
async function claimThroughQueueClaim(result: { kind: "c5_held" } | { kind: "root_deferred" }) {
  claimGuardMock.mockReset();
  claimGuardMock.mockResolvedValue(result);
  const agentId = `agent-${result.kind}`;
  const companyId = `co-${result.kind}`;
  const runId = `run-${result.kind}`;
  const db = {} as Db; // 이 경로는 PgTransaction 이 아니고 proceed 판정은 db 를 건드리지 않는다.
  const { claimQueuedRun } = createHeartbeatQueueClaim({
    db, c5OwnerRuntime: undefined,
    getAgent: async () => agentRow(agentId, companyId),
    countRunningRunsForAgent: async () => 0,
    cancelRun: vi.fn(async () => {}),
    setWakeupStatus: vi.fn(async () => {}),
    recordQueueTransitionEvent: vi.fn(async () => {}),
    getExecuteRun: () => vi.fn(async () => {}),
    getResumeQueuedRuns: () => vi.fn(async () => {}),
    getDrainC5RootNotifications: () => vi.fn(async () => {}),
    getFollowupQueueDeps: () => ({}) as never,
  });
  const outcome = await claimQueuedRun(queuedRunRow(runId, agentId, companyId));
  return { outcome, runId };
}

describe("claimQueuedRun rework r3: release the probe lease when the run is not started", () => {
  it("releases the lease on a c5_held claim so another run is admitted", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    const { outcome } = await claimThroughQueueClaim({ kind: "c5_held" });
    expect(outcome.kind).toBe("c5_held");
    // run 은 queued 로 남는다(시작되지 않음): 다른 run 이 곧바로 재입장할 수 있어야 한다.
    expect(globalUsageLimitGate.claimProviderProbe(KEY, "other-run")).toBe("admitted");
  });

  it("releases the lease on a root_deferred claim so another run is admitted", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    const { outcome } = await claimThroughQueueClaim({ kind: "root_deferred" });
    expect(outcome.kind).toBe("root_deferred");
    expect(globalUsageLimitGate.claimProviderProbe(KEY, "other-run")).toBe("admitted");
  });
});

