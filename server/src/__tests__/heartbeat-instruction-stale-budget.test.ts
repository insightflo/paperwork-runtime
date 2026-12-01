import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agentWikiEntries,
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  operatorDecisions,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { OPERATOR_INSTRUCTION_STALE_TIMEOUT_MS_ENV } from "../services/heartbeat-instruction-stale-budget.js";
import { createHeartbeatRunLog } from "../services/heartbeat-run-log.js";
import type { RunLogStore } from "../services/run-log-store.js";
import { approvalWaitFixtures } from "./helpers/approval-wait-fixtures.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/runtime-broad-scan-hook.js", () => ({
  evaluateRuntimeBroadScanHook: vi.fn(async () => ({ intercepted: false })),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const ACTIVE_TIMEOUT_MS = 900_000;
const INSTRUCTION_BUDGET_MS = 2_700_000;
const SWEEP_OPTS = { activeExecutionTimeoutMs: ACTIVE_TIMEOUT_MS, queuedStaleThresholdMs: 0 } as const;

function instructionContext(issueId: string, instructionId: string) {
  return {
    issueId,
    paperclipOperatorInstructionsUnconsumed: [{ id: instructionId, body: "re-apply CMS", createdAt: new Date().toISOString() }],
  };
}

function decisionContext(issueId: string, decisionId: string) {
  return { issueId, wakeReason: "operator_decision_resolved", operatorDecisionId: decisionId };
}

describeEmbeddedPostgres("operator instruction stale budget", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let fixtures: ReturnType<typeof approvalWaitFixtures>;
  const childProcesses = new Set<ChildProcess>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instruction-stale-budget-");
    db = createDb(tempDb.connectionString);
    fixtures = approvalWaitFixtures(db);
  }, 60_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    runningProcesses.clear();
    for (const child of childProcesses) child.kill("SIGKILL");
    childProcesses.clear();
    await db.delete(workflowTransitionEvents);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(operatorDecisions);
    await db.delete(issues);
    await db.delete(agentWikiEntries);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedRunningInstruction(input: {
    silentForMs: number;
    context?: Record<string, unknown> | ((issueId: string) => Record<string, unknown>);
    instructionId?: string;
  }) {
    const { companyId, agentId, issueId } = await fixtures.seedBase();
    const instructionId = input.instructionId ?? randomUUID();
    const { runId } = await fixtures.seedRun({ companyId, agentId, issueId, status: "running" });
    const silentSince = new Date(Date.now() - input.silentForMs);
    await db.update(heartbeatRuns).set({
      contextSnapshot: typeof input.context === "function" ? input.context(issueId) : input.context ?? instructionContext(issueId, instructionId),
      startedAt: silentSince,
      updatedAt: silentSince,
    }).where(eq(heartbeatRuns.id, runId));
    const child = spawn("sleep", ["60"]);
    childProcesses.add(child);
    runningProcesses.set(runId, { child, graceSec: 1 });
    return { companyId, agentId, issueId, instructionId, runId };
  }

  async function runRow(runId: string) {
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return row ?? null;
  }

  it("keeps an operator-decision instruction run alive after 1000 silent seconds so it can complete", async () => {
    const decisionId = randomUUID();
    const seeded = await seedRunningInstruction({
      silentForMs: 1_000_000,
      context: (issueId) => decisionContext(issueId, decisionId),
    });

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(0);
    expect((await runRow(seeded.runId))?.status).toBe("running");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, seeded.runId));
    expect((await runRow(seeded.runId))?.status).toBe("succeeded");
  });

  it("times out an instruction run silent beyond the default 2700s budget and names the instruction", async () => {
    const seeded = await seedRunningInstruction({ silentForMs: INSTRUCTION_BUDGET_MS + 1_000 });

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const row = await runRow(seeded.runId);
    expect(row?.status).toBe("timed_out");
    expect(row?.errorCode).toBe("execution_stale_timeout");
    expect(row?.error).toContain("2700s");
    expect(row?.error).toContain(seeded.instructionId);
  });

  it("keeps the normal silent run timeout unchanged at 900s", async () => {
    const seeded = await seedRunningInstruction({
      silentForMs: ACTIVE_TIMEOUT_MS + 1_000,
      context: { note: "ordinary run" },
    });

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const row = await runRow(seeded.runId);
    expect(row?.status).toBe("timed_out");
    expect(row?.errorCode).toBe("execution_stale_timeout");
    expect(row?.error).toContain("900s");
    expect(row?.error).not.toContain(seeded.instructionId);
  });

  it("honors the configured operator-instruction stale budget", async () => {
    vi.stubEnv(OPERATOR_INSTRUCTION_STALE_TIMEOUT_MS_ENV, "950000");
    const seeded = await seedRunningInstruction({ silentForMs: 951_000 });

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);

    expect(result.reaped).toBe(1);
    const row = await runRow(seeded.runId);
    expect(row?.status).toBe("timed_out");
    expect(row?.errorCode).toBe("execution_stale_timeout");
    expect(row?.error).toContain("950s");
    expect(row?.error).toContain(seeded.instructionId);
  });

  it("resets the stale clock when output produces a progress heartbeat", async () => {
    const seeded = await seedRunningInstruction({ silentForMs: INSTRUCTION_BUDGET_MS + 1_000 });
    const before = await runRow(seeded.runId);
    const store: RunLogStore = {
      begin: async () => ({ store: "local_file", logRef: "test-log" }),
      append: async () => undefined,
      finalize: async () => ({ bytes: 0, compressed: false }),
      read: async () => ({ content: "" }),
    };
    const log = createHeartbeatRunLog({
      db,
      getRun: () => before!,
      adapterType: "codex_local",
      context: {},
      config: {},
      store,
      getRedactionOptions: async () => ({}),
      appendEvent: async () => undefined,
      appendBroadScanEvent: async () => undefined,
    });

    await log.onLog("stdout", "checkpoint: still working\n");
    const touched = await runRow(seeded.runId);
    expect(touched?.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());

    const result = await heartbeatService(db).reapOrphanedRuns(SWEEP_OPTS);
    expect(result.reaped).toBe(0);
    expect((await runRow(seeded.runId))?.status).toBe("running");
  });
});
