import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import { heartbeatRuns } from "@paperwork/db";

vi.mock("../middleware/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat-agent-cancellation.js", () => ({
  createHeartbeatAgentCancellation: () => ({ cancelRunInternal: vi.fn() }),
  publishHeartbeatRunStatus: vi.fn(),
}));
vi.mock("../services/heartbeat-finalization/shadow-writes.js", () => ({ recordHeartbeatTerminalOutcomeShadow: vi.fn(async () => undefined) }));
vi.mock("../services/heartbeat-finalization/shadow-terminal-hook.js", () => ({ maybeRecordTerminalFinalization: vi.fn(async () => undefined) }));
vi.mock("../services/paperwork-engine-heartbeat-shadow.js", () => ({ triggerShadowValidateHeartbeatTransition: vi.fn() }));
vi.mock("../services/heartbeat-finalization/flag.js", () => ({ isHeartbeatFinalizationV1Enabled: vi.fn(async () => false) }));
vi.mock("../services/missions/terminal-cleanup-authority.js", () => ({
  captureMissionTerminalAuthority: vi.fn(async () => ({ missionStatus: "cancelled", epoch: 1 })),
  lockAndCheckMissionTerminalAuthority: vi.fn(async () => true),
}));
vi.mock("../services/missions/terminal-cleanup-processes.js", () => ({
  captureMissionTerminalProcesses: vi.fn(() => []),
  stopMissionTerminalProcesses: vi.fn(),
}));
vi.mock("../services/missions/mission-work-settlement.js", () => ({
  lockMissionOwnerHumanSettlements: vi.fn(async () => []),
  closeLockedOwnerHumanSettlements: vi.fn(async () => undefined),
}));
vi.mock("../services/heartbeat-finalization/lifecycle-active.js", () => ({
  lifecycleActiveClause: vi.fn(async () => undefined),
  lifecycleInFlightClause: vi.fn(async () => undefined),
}));

import { deriveHeartbeatSpanId, deriveTraceId, getObservabilityExporter, LangfuseObservabilityExporter } from "../lib/observability/index.js";
import { heartbeatService } from "../services/heartbeat.js";
import { setHeartbeatRunStatus } from "../services/heartbeat-queue-lifecycle.js";
import { runMissionTerminalCleanup } from "../services/missions/terminal-cleanup-fence.js";
import { executeTerminalEffectIntents } from "../services/workflow/run-terminal-effect-executor.js";

const ENV_KEYS = ["PAPERWORK_LANGFUSE_ENABLED", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL"] as const;
const savedEnv: Record<string, string | undefined> = {};

function createRunRow(overrides: Record<string, unknown> = {}) {
  const startedAt = new Date(1_733_410_000_000);
  return {
    id: "ac4357b4-1111-4000-8000-000000000294", companyId: "company-p117", agentId: "agent-p117", issueId: "issue-294",
    invocationSource: "assignment", triggerDetail: "issue_assigned", status: "running", startedAt, finishedAt: null as Date | null,
    error: null as string | null, errorCode: null as string | null, wakeupRequestId: null as string | null,
    workflowStepRunId: null as string | null, workflowExecutionGeneration: null as number | null, executionScopeKind: null as string | null,
    executionEpoch: null as number | null, executionToken: null as string | null, executorOwnerId: null as string | null,
    executorOwnerLeaseEpoch: null as number | null, executorOwnerLeaseToken: null as string | null, retryOfRunId: null as string | null,
    processLossRetryCount: 0, exitCode: null as number | null, signal: null as string | null,
    usageJson: null as Record<string, unknown> | null, resultJson: null as Record<string, unknown> | null,
    sessionIdAfter: null as string | null, stdoutExcerpt: null as string | null, stderrExcerpt: null as string | null,
    logBytes: null as number | null, logSha256: null as string | null, logCompressed: false, processPid: null as number | null,
    contextSnapshot: { missionId: "mission-294" } as Record<string, unknown>, createdAt: startedAt, updatedAt: startedAt,
    ...overrides,
  };
}

function makeChain(resolveRows: (table: unknown) => unknown[]) {
  let targetTable: unknown = null;
  const chain: Record<string, unknown> = {
    from: vi.fn((table: unknown) => { targetTable = table; return chain; }),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    orderBy: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    for: vi.fn(async () => resolveRows(targetTable)),
    then: (onFulfilled: (v: unknown) => unknown) => Promise.resolve(resolveRows(targetTable)).then(onFulfilled),
  };
  return chain;
}

function createStatefulMockDb(runRow: ReturnType<typeof createRunRow>, opts?: { throwOnTxUpdate?: boolean }) {
  const makeExecutor = (isTx: boolean) => ({
    select: vi.fn(() => makeChain((table) => (table === heartbeatRuns ? [{ ...runRow }] : []))),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((patch: Record<string, unknown>) => ({
        where: vi.fn(() => {
          const applyPatch = () => {
            if (isTx && opts?.throwOnTxUpdate) throw new Error("simulated_tx_rollback");
            if (table !== heartbeatRuns) return [];
            Object.assign(runRow, patch);
            return [{ ...runRow }];
          };
          return Object.assign(Promise.resolve().then(applyPatch), { returning: vi.fn(async () => applyPatch()) });
        }),
      })),
    })),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoNothing: vi.fn(async () => undefined), returning: vi.fn(async () => []) })) })),
    delete: vi.fn(() => ({ where: vi.fn(async () => []) })),
    execute: vi.fn(async () => ({ rows: [] })),
  });
  return Object.assign(makeExecutor(false), {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(makeExecutor(true))),
  }) as unknown as Db;
}

function createExporterHarness() {
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  const exporter = new LangfuseObservabilityExporter({ fetchFn: fetchMock as unknown as typeof fetch });
  vi.spyOn(getObservabilityExporter(), "enqueueSpan").mockImplementation((span) => exporter.enqueueSpan(span));
  return { fetchMock, exporter };
}

function extractSpans(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.flatMap(([, init]) => {
    const body = JSON.parse(String((init as RequestInit).body)) as {
      resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }>;
    };
    return body.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
  });
}

function getAttr(span: Record<string, unknown>, key: string) {
  const attrs = span.attributes as Array<{ key: string; value: { stringValue?: string; intValue?: string } }>;
  return attrs.find((a) => a.key === key)?.value;
}

describe("P1-17 heartbeat terminal observability wiring contracts", () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-p117-wire";
    process.env.LANGFUSE_SECRET_KEY = "sk-p117-wire";
    process.env.LANGFUSE_BASE_URL = "http://127.0.0.1:3999";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("1. finalizeLinkedRunsForIssueStatus -> backfillTerminalRunEvidence emits single coalesced heartbeat.run GENERATION with tokens & model", async () => {
    const { fetchMock, exporter } = createExporterHarness();
    const runRow = createRunRow();
    const svc = heartbeatService(createStatefulMockDb(runRow));

    const finalized = await svc.finalizeLinkedRunsForIssueStatus({ issueId: "issue-294", companyId: "company-p117", status: "done" });
    expect(finalized.runIds).toEqual([runRow.id]);
    expect(runRow.status).toBe("succeeded");

    await svc.backfillTerminalRunEvidence(
      runRow.id,
      {
        exitCode: 0,
        usageJson: { inputTokens: 32801, outputTokens: 3435, cachedInputTokens: 126592, model: "provider/model-example/glm-5.3-flash", provider: "ocx", costUsd: 0.012 },
      },
      { paperclipExecutionTarget: { adapterType: "pi_local", provider: "ocx", model: "provider/model-example/glm-5.3-flash" } },
    );
    await exporter.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [span] = extractSpans(fetchMock);
    expect(span!.name).toBe("heartbeat.run");
    expect(span!.traceId).toBe(deriveTraceId("mission-294"));
    expect(span!.spanId).toBe(deriveHeartbeatSpanId(runRow.id));
    expect(getAttr(span!, "gen_ai.usage.input_tokens")?.intValue).toBe("32801");
    expect(getAttr(span!, "gen_ai.usage.output_tokens")?.intValue).toBe("3435");
    expect(getAttr(span!, "gen_ai.request.model")?.stringValue).toBe("provider/model-example/glm-5.3-flash");
    expect(getAttr(span!, "paperwork.adapter_type")?.stringValue).toBe("pi_local");
    expect(JSON.parse(getAttr(span!, "langfuse.observation.usage_details")?.stringValue ?? "{}")).toEqual({
      input: 32801, output: 3435, cache_read_input_tokens: 126592,
    });
  });

  it("2. preserveActualRunEvidence emits only after commit, never on rollback, unchanged, or conflict", async () => {
    const { fetchMock, exporter } = createExporterHarness();
    const committedRow = createRunRow({ status: "failed", errorCode: "guard_error", finishedAt: new Date(1_733_410_005_000) });
    const committedSvc = heartbeatService(createStatefulMockDb(committedRow));

    expect(await committedSvc.preserveActualRunEvidence(committedRow as never, {})).toBe(true);
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const usage = { inputTokens: 700, outputTokens: 120, model: "provider/model-example/glm-5.3-flash", provider: "ocx" };
    expect(await committedSvc.preserveActualRunEvidence(committedRow as never, { usageJson: usage })).toBe(true);
    await exporter.flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAttr(extractSpans(fetchMock)[0]!, "gen_ai.usage.input_tokens")?.intValue).toBe("700");

    fetchMock.mockClear();
    expect(await committedSvc.preserveActualRunEvidence(committedRow as never, { usageJson: { inputTokens: 999 } })).toBe(false);
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();

    const rollbackRow = createRunRow({ status: "failed", errorCode: "guard_error", finishedAt: new Date(1_733_410_005_000) });
    const rollbackSvc = heartbeatService(createStatefulMockDb(rollbackRow, { throwOnTxUpdate: true }));
    await expect(rollbackSvc.preserveActualRunEvidence(rollbackRow as never, { usageJson: usage })).rejects.toThrow("simulated_tx_rollback");
    await exporter.flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("3. covers run-terminal-effect-executor, mission cleanup post-commit, setHeartbeatRunStatus, and structural exhaustiveness", async () => {
    const { fetchMock, exporter } = createExporterHarness();
    const effectRun = createRunRow({ id: "run-effect-1", status: "running" });
    let selectIdx = 0;
    const effectDb = {
      select: vi.fn(() => {
        const idx = selectIdx++;
        if (idx === 0) return makeChain(() => [{ companyId: "company-p117", missionId: "mission-294" }]);
        if (idx === 1) return makeChain(() => [{ id: "intent-1", companyId: "company-p117", terminalDecisionId: "dec-1", effectKind: "cancel_heartbeat_run", targetId: "run-effect-1", attemptCount: 0 }]);
        return makeChain(() => [{ ...effectRun }]);
      }),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => {
            const rows = table === heartbeatRuns ? [{ ...effectRun, ...patch }] : [];
            return Object.assign(Promise.resolve(rows), { returning: vi.fn(async () => rows) });
          }),
        })),
      })),
    } as unknown as Db;

    await executeTerminalEffectIntents(effectDb, "dec-1");
    await setHeartbeatRunStatus(createStatefulMockDb(createRunRow({ id: "run-status-1", status: "running" })), "run-status-1", "succeeded");

    const cleanupDb = createStatefulMockDb(createRunRow({ id: "run-cleanup-1", status: "running" }));
    const missionSnapshot = { id: "mission-294", companyId: "company-p117", ownerAgentId: "agent-p117", status: "cancelled" } as never;
    await runMissionTerminalCleanup(cleanupDb, {
      companyId: "company-p117", missionId: "mission-294", status: "cancelled", now: new Date(1_733_410_008_000),
      completedAt: null, missionSnapshot, beforeTerminalCleanup: async () => false,
    });
    await exporter.flush();
    expect(extractSpans(fetchMock).map((s) => s.spanId)).toEqual([
      deriveHeartbeatSpanId("run-effect-1"),
      deriveHeartbeatSpanId("run-status-1"),
    ]);

    await runMissionTerminalCleanup(cleanupDb, {
      companyId: "company-p117", missionId: "mission-294", status: "cancelled", now: new Date(1_733_410_009_000),
      completedAt: null, missionSnapshot,
    });
    await exporter.flush();
    expect(extractSpans(fetchMock).map((s) => s.spanId)).toContain(deriveHeartbeatSpanId("run-cleanup-1"));

    const readSvc = (rel: string) => fs.readFile(path.resolve(import.meta.dirname, rel), "utf8");
    const [hbSrc, eventWriterSrc, lifecycleSrc, effectSrc, cleanupResSrc, cleanupFenceSrc, finalizeLinkedSrc] = await Promise.all([
      readSvc("../services/heartbeat.ts"),
      readSvc("../services/heartbeat-run-event-writer.ts"),
      readSvc("../services/heartbeat-queue-lifecycle.ts"),
      readSvc("../services/workflow/run-terminal-effect-executor.ts"),
      readSvc("../services/missions/terminal-cleanup-resources.ts"),
      readSvc("../services/missions/terminal-cleanup-fence.ts"),
      readSvc("../services/heartbeat-finalize-linked-runs.ts"),
    ]);
    expect(lifecycleSrc).toContain("notifyHeartbeatRunTerminalObservability(updated)");
    expect(eventWriterSrc).toContain("notifyHeartbeatRunTerminalObservability(updated, contextSnapshotPatch ? { contextSnapshotPatch } : undefined)");
    expect(hbSrc).toContain("[EXECUTION_TARGET_CONTEXT_KEY]: context[EXECUTION_TARGET_CONTEXT_KEY]");
    expect(eventWriterSrc).toContain("if (result.updatedRun && isTerminalHeartbeatRunStatus(result.updatedRun.status)) notifyHeartbeatRunTerminalObservability(result.updatedRun)");
    expect(finalizeLinkedSrc).toContain("notifyHeartbeatRunTerminalObservability(updated)");
    expect(hbSrc).toContain("notifyHeartbeatRunTerminalObservability(setupFailedRun)");
    expect(effectSrc).toContain("notifyHeartbeatRunTerminalObservability(updated)");
    expect(cleanupResSrc).not.toContain("notifyHeartbeatRunTerminalObservability");
    expect(cleanupFenceSrc).toContain("for (const run of settled.terminalizedRuns) notifyHeartbeatRunTerminalObservability(run)");
  });
});
