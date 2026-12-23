import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const reconcilerMocks = vi.hoisted(() => ({
  retry: vi.fn(async () => []),
  runnable: vi.fn(async () => []),
  deadlocked: vi.fn(async () => []),
  childWaits: vi.fn(async () => []),
  terminalToolQueue: vi.fn(async () => 0),
  grace: vi.fn(async () => []),
  boundaryEnabled: vi.fn(async () => false),
  childStartTimeout: vi.fn(async () => "native"),
  reworkActive: vi.fn(async () => false),
  settleStuck: vi.fn(async () => ({ runId: "", action: "skipped" })),
  gateA: vi.fn(async () => ({ evaluated: 0, executed: 0, skipped: 0 })),
  decisionGateOutcomes: vi.fn(async () => 0),
  // [APPROVAL-GATE-1224] reconcileWorkflow 의 새 주기 재개 패스도 다른 패스와 같은 방식으로 목킹한다.
  humanWaitResume: vi.fn(async () => ({ synced: 0, failed: 0 })),
  humanWaitExempt: vi.fn(async () => false),
}));

vi.mock("../services/workflow/retry-reconciler.js", () => ({ reconcileDueWorkflowStepRetries: reconcilerMocks.retry }));
vi.mock("../services/workflow/runnable-step-wakeups-reconciler.js", () => ({ reconcileRunnableWorkflowStepWakeups: reconcilerMocks.runnable }));
vi.mock("../services/workflow/deadlock-reconciler.js", () => ({ reconcileDeadlockedWorkflowRuns: reconcilerMocks.deadlocked }));
vi.mock("../services/workflow/workflow-child-execution.js", () => ({ reconcileWorkflowChildStepWaits: reconcilerMocks.childWaits }));
vi.mock("../services/workflow/tool-queue-terminal-settlement.js", () => ({ settleTerminalToolQueueClaims: reconcilerMocks.terminalToolQueue }));
vi.mock("../services/workflow/grace-waiting-control-node-reconciler.js", () => ({ reconcileGraceWaitingControlNodes: reconcilerMocks.grace }));
vi.mock("../services/workflow/run-terminal-boundary-flag.js", () => ({ isRunTerminalBoundaryV1Enabled: reconcilerMocks.boundaryEnabled }));
vi.mock("../services/workflow/workflow-child-start-recovery-timeout.js", () => ({ reconcileUnmaterializedChildStartTimeout: reconcilerMocks.childStartTimeout }));
vi.mock("../services/workflow/rework-liveness.js", () => ({ hasActiveWorkflowReworkIteration: reconcilerMocks.reworkActive }));
vi.mock("../services/workflow/failure-cascade-finalization.js", () => ({ settleStuckFailureCascade: reconcilerMocks.settleStuck }));
vi.mock("../services/workflow/decision-gate-a-evaluator.js", () => ({ reconcileGateACheckpointStalls: reconcilerMocks.gateA }));
vi.mock("../services/workflow/decision-gate-outcome-backprop.js", () => ({ reconcilePendingDecisionGateOutcomes: reconcilerMocks.decisionGateOutcomes }));
vi.mock("../services/workflow/human-wait-engine-card.js", () => ({
  reconcileHumanWaitResumableRuns: reconcilerMocks.humanWaitResume,
  hasPendingHumanWaitEngineCard: reconcilerMocks.humanWaitExempt,
}));

import {
  buildMissionScopedWakeupRequestQuery,
  listMissionScopedWakeupRequests,
} from "../services/missions/governance-wakeup-requests.js";
import { listMissionGovernanceThread } from "../services/missions/governance-thread.js";
import { reconcileOrphanStepRuns, reconcileWorkflow } from "../services/workflow/reconciler.js";

function createSelectCountingDb() {
  const select = vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(async () => []),
    })),
  }));
  return { db: { select } as unknown as Db, select };
}

describe("mission wakeup scoped projection", () => {
  it("builds a targeted projection with typed and legacy payload scope predicates", async () => {
    const inspectionDb = createDb("postgres://paperclip:paperclip@127.0.0.1:1/paperclip");
    try {
      const companyId = randomUUID();
      const missionId = randomUUID();
      const issueId = randomUUID();
      const wakeupId = randomUUID();
      const runId = randomUUID();
      const query = buildMissionScopedWakeupRequestQuery(inspectionDb, {
        companyId,
        missionId,
        issueIds: [issueId],
        wakeupIds: [wakeupId],
        runIds: [runId],
      });

      expect(query).not.toBeNull();
      const compiled = query!.toSQL();
      expect(compiled.sql.toLowerCase()).not.toContain("select *");
      expect(compiled.sql.toLowerCase().match(/union all/g)).toHaveLength(5);
      expect(compiled.sql).toContain('"payload"');
      expect(compiled.sql).not.toContain('"quality_acceptance"');
      expect(compiled.sql).toContain('"status"');
      expect(compiled.sql).toContain('"mission_id"');
      expect(compiled.sql).toContain('"issue_id"');
      expect(compiled.sql).toContain('"run_id"');
      expect(compiled.sql).toContain("->>'missionId'");
      expect(compiled.sql).toContain("->>'issueId'");
      expect(compiled.sql.match(/"payload" \? 'missionId'/g)).toHaveLength(1);
      expect(compiled.sql.match(/"payload" \? 'issueId'/g)).toHaveLength(1);
      expect(compiled.params).toEqual(expect.arrayContaining([companyId, missionId, issueId, wakeupId, runId]));
    } finally {
      await inspectionDb.$client.end({ timeout: 1 });
    }
  });

  it("returns an empty result without touching the database when every scope input is empty", async () => {
    const select = vi.fn(() => {
      throw new Error("unexpected database read");
    });
    const db = { select } as unknown as Db;

    await expect(listMissionScopedWakeupRequests(db, {
      companyId: randomUUID(),
      missionId: "",
      issueIds: [],
      wakeupIds: [],
      runIds: [],
    })).resolves.toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });
});

describe("orphan step maintenance cadence", () => {
  it("runs the anti-join initially, skips the five-minute repeat, and runs again at the interval", async () => {
    const { db, select } = createSelectCountingDb();
    const intervalMs = 3_600_000;

    await reconcileWorkflow(db, { orphanStepMaintenanceNow: new Date(0), orphanStepMaintenanceIntervalMs: intervalMs });
    expect(select).toHaveBeenCalledTimes(2);

    await reconcileWorkflow(db, { orphanStepMaintenanceNow: new Date(5 * 60_000), orphanStepMaintenanceIntervalMs: intervalMs });
    expect(select).toHaveBeenCalledTimes(3);

    await reconcileWorkflow(db, { orphanStepMaintenanceNow: new Date(intervalMs), orphanStepMaintenanceIntervalMs: intervalMs });
    expect(select).toHaveBeenCalledTimes(5);
  });

  it("honors the maintenance interval environment override when no option override is given", async () => {
    vi.stubEnv("PAPERCLIP_ORPHAN_STEP_MAINTENANCE_INTERVAL_MS", "7200000");
    try {
      vi.resetModules();
      const freshReconciler = await import("../services/workflow/reconciler.js");
      const { db, select } = createSelectCountingDb();

      await freshReconciler.reconcileWorkflow(db, { orphanStepMaintenanceNow: new Date(0) });
      expect(select).toHaveBeenCalledTimes(2);

      await freshReconciler.reconcileWorkflow(db, { orphanStepMaintenanceNow: new Date(3_600_000) });
      expect(select).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps direct manual orphan reconciliation calls ungated", async () => {
    const { db, select } = createSelectCountingDb();

    await reconcileOrphanStepRuns(db);
    await reconcileOrphanStepRuns(db);

    expect(select).toHaveBeenCalledTimes(2);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping embedded Postgres wakeup scope test: ${embeddedPostgresSupport.reason ?? "unsupported"}`);
}

describeEmbeddedPostgres("mission governance wakeup rows", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("wakeup-governance-scope-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("returns the same scoped wakeups including legacy payload-only mission and issue rows", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const missionId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const heartbeatLinkedWakeupId = randomUUID();
    const legacyMissionWakeupId = randomUUID();
    const legacyIssueWakeupId = randomUUID();
    const multiScopeWakeupId = randomUUID();
    const unrelatedWakeupId = randomUUID();
    const crossCompanyWakeupId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Wakeup Scope", issuePrefix: `WS${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}` },
      { id: otherCompanyId, name: "Other Scope", issuePrefix: `OS${otherCompanyId.replaceAll("-", "").slice(0, 6).toUpperCase()}` },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Scoped owner", role: "operator", status: "active", adapterType: "codex_local" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other owner", role: "operator", status: "active", adapterType: "codex_local" },
    ]);
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Scoped mission", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: "Scoped issue", status: "blocked", priority: "high", assigneeAgentId: agentId, issueNumber: 1 });
    await db.insert(agentWakeupRequests).values([
      { id: heartbeatLinkedWakeupId, companyId, agentId, source: "test", reason: "heartbeat-linked", payload: {}, status: "queued" },
      { id: legacyMissionWakeupId, companyId, agentId, source: "test", reason: "legacy-mission", payload: { missionId }, status: "queued" },
      { id: legacyIssueWakeupId, companyId, agentId, source: "test", reason: "legacy-issue", payload: { issueId }, status: "queued" },
      { id: multiScopeWakeupId, companyId, agentId, source: "test", reason: "multi-scope", missionId, issueId, payload: { missionId, issueId }, status: "queued" },
      { id: unrelatedWakeupId, companyId, agentId, source: "test", reason: "unrelated", payload: { missionId: randomUUID(), issueId: randomUUID() }, status: "queued" },
      { id: crossCompanyWakeupId, companyId: otherCompanyId, agentId: otherAgentId, source: "test", reason: "cross-company", payload: { missionId, issueId }, status: "queued" },
    ]);
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      status: "failed",
      wakeupRequestId: heartbeatLinkedWakeupId,
      startedAt: new Date("2026-05-20T00:04:00Z"),
      finishedAt: new Date("2026-05-20T00:05:00Z"),
    });

    const thread = await listMissionGovernanceThread(db, { companyId, missionId });
    const wakeupEvents = thread?.events.filter((event) => event.sourceRef.type === "agent_wakeup_request") ?? [];
    const wakeupIds = wakeupEvents.map((event) => event.sourceRef.id);

    expect(wakeupIds).toEqual(expect.arrayContaining([
      heartbeatLinkedWakeupId,
      legacyMissionWakeupId,
      legacyIssueWakeupId,
      multiScopeWakeupId,
    ]));
    expect(wakeupIds).not.toContain(unrelatedWakeupId);
    expect(wakeupIds).not.toContain(crossCompanyWakeupId);
    expect(wakeupIds.filter((id) => id === multiScopeWakeupId)).toHaveLength(1);
    expect(wakeupEvents.find((event) => event.sourceRef.id === legacyMissionWakeupId)?.summary).toBe("legacy-mission");
    expect(wakeupEvents.find((event) => event.sourceRef.id === legacyIssueWakeupId)?.summary).toBe("legacy-issue");
  });
});
