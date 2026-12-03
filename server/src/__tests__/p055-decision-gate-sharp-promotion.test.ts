import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, missions, workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildCheckpointEvidenceEnvelope, type CheckpointEvidenceInput } from "../services/workflow/checkpoint-evidence.js";
import { getDecisionGateSharpMode, getDecisionGateSharpPromotionConfig } from "../services/workflow/checkpoint-model-flag.js";
import { evaluateDecisionGate, type DecisionGateAction, type DecisionGateProvider } from "../services/workflow/decision-gate-plugin.js";
import { buildDecisionGateSignature, extractDecisionGateSignatureFromEnvelope, type DecisionGate, type DecisionGateSignatureInput } from "../services/workflow/decision-gate-signature.js";
import {
  DECISION_GATE_EVENT_SCHEMA_VERSION, DEFAULT_DECISION_GATE_PROMOTION_CONFIG, foldDecisionGateHistory,
  isExecutableSharpActionV1, isHardDeniedSharpAction, type DecisionGateHistoryEvent,
  type DecisionGateOutcomeClass, type DecisionGateSource, type IsolatedOutcomeReason,
} from "../services/workflow/decision-gate-promotion.js";
import {
  DECISION_GATE_LAYER, DECISION_GATE_SHARP_PROVIDER_ID, DECISION_GATE_SHARP_REASON,
  evaluateDecisionGateWithSharpPromotion, insertDecisionGateOutcome, insertDecisionGateVerdict,
  loadDecisionGatePromotionState, type DecisionGateCheckpointAttempt, type DecisionGateLedgerDb,
} from "../services/workflow/decision-gate-store.js";

let embedded: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
beforeAll(async () => { embedded = await startEmbeddedPostgresTestDatabase("p055-sharp-"); db = createDb(embedded.connectionString); }, 60_000);
afterAll(async () => { await db?.$client.end(); await embedded?.cleanup(); });
beforeEach(() => { vi.unstubAllEnvs(); });

const HASH_A = "a".repeat(64);
const SIG_KEY = "dg.sig.v1:C:0123456789abcdef01234567";
const SIG_BASE: DecisionGateSignatureInput = {
  gate: "C", runStatus: "running", stepStatus: "failed", errorCode: "COLLECT_HTTP_404", errorCategory: "collect_source",
  failingCheckIds: ["schema", "freshness"], hasArtifacts: true, livenessAlive: true, stepKind: "tool", workflowMode: "static_dag",
};
const mkAttempt = (o: Partial<DecisionGateCheckpointAttempt> = {}): DecisionGateCheckpointAttempt => ({
  companyId: randomUUID(), missionId: randomUUID(), workflowRunId: randomUUID(), stepRunId: randomUUID(),
  executionGeneration: 1, iterationIndex: 0, retryCount: 0, ...o,
});
const mkVer = (a: DecisionGateCheckpointAttempt, observedStatus = "completed") => ({
  kind: "exact_attempt_terminal_state" as const, observedStatus,
  observedExecutionGeneration: a.executionGeneration, observedIterationIndex: a.iterationIndex, observedRetryCount: a.retryCount,
});
const mkPair = (o: { gate?: DecisionGate; action?: DecisionGateAction; decisionSource?: DecisionGateSource; outcomeClass?: DecisionGateOutcomeClass; isolatedReason?: IsolatedOutcomeReason } = {}): DecisionGateHistoryEvent[] => {
  const vid = randomUUID(), a = mkAttempt(), gate = o.gate ?? "C", action = o.action ?? "continue";
  const decisionSource = o.decisionSource ?? "tier2", outcomeClass = o.outcomeClass ?? "success";
  return [
    { id: vid, eventType: "decision_gate_verdict", payload: { schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION, gate, signatureKey: SIG_KEY, evidenceHash: HASH_A, checkpoint: a, action, actionParamsCanonical: null, decisionSource, providerId: decisionSource === "sharp" ? DECISION_GATE_SHARP_PROVIDER_ID : "tier2", sharpMode: "on" } },
    { id: randomUUID(), eventType: "decision_gate_outcome", payload: { schemaVersion: DECISION_GATE_EVENT_SCHEMA_VERSION, gate, signatureKey: SIG_KEY, verdictEventId: vid, checkpoint: a, action, decisionSource, outcomeClass, ...(o.isolatedReason ? { isolatedReason: o.isolatedReason } : {}), verification: mkVer(a, outcomeClass === "success" ? "completed" : "failed") } },
  ];
};
const nPairs = (n: number, o: Parameters<typeof mkPair>[0] = {}) => Array.from({ length: n }, () => mkPair(o)).flat();
const mkEvidence = (a: DecisionGateCheckpointAttempt, extra: Partial<CheckpointEvidenceInput> = {}) => buildCheckpointEvidenceEnvelope({
  toolResult: { data: { checks: [{ id: "schema", ok: false, detail: "detail-A" }] } },
  error: { code: "COLLECT_HTTP_404", message: "msg-A https://secret.invalid", category: "collect_source" },
  state: { companyId: a.companyId, missionId: a.missionId, workflowRunId: a.workflowRunId, workflowStepRunId: a.stepRunId, stepId: "collect", runStatus: "running", stepStatus: "failed", executionGeneration: a.executionGeneration },
  artifacts: [{ stepId: "collect", title: "out.json", uri: "https://a.test/1", updatedAt: "2026-12-01T00:00:00Z" }],
  liveness: { heartbeatRunId: randomUUID(), lastHeartbeatAt: "2026-12-01T00:00:00Z", now: "2026-12-01T00:00:10Z" },
  attempts: { retryCount: 0 }, ...extra,
});
const mkProvider = (action: DecisionGateAction = "rerun_step"): DecisionGateProvider =>
  ({ id: "tier2-provider", decide: vi.fn(async () => ({ action, reason: `choose ${action}` })) });

async function seedWorld() {
  const companyId = randomUUID(), agentId = randomUUID(), missionId = randomUUID(), workflowId = randomUUID(), workflowRunId = randomUUID(), stepRunId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "P055 Co", issuePrefix: companyId.replace(/-/g, "").slice(0, 10) });
  await db.insert(agents).values({ id: agentId, companyId, name: "p055-agent" });
  await db.insert(missions).values({ id: missionId, companyId, title: "P055", ownerAgentId: agentId });
  await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "wf", stepsJson: [] });
  await db.insert(workflowRuns).values({ id: workflowRunId, companyId, missionId, workflowId, status: "running", input: {}, triggeredBy: agentId });
  await db.insert(workflowStepRuns).values({ id: stepRunId, workflowRunId, stepId: "collect", status: "failed", executionGeneration: 1, retryCount: 0, iterationIndex: 0 });
  return { companyId, agentId, missionId, workflowId, workflowRunId, stepRunId };
}
async function seedPairs(w: Awaited<ReturnType<typeof seedWorld>>, signatureKey: string, specs: Array<{ outcomeClass?: DecisionGateOutcomeClass; baseTimeMs?: number }>) {
  for (let i = 0; i < specs.length; i += 1) {
    const s = specs[i]!, a: DecisionGateCheckpointAttempt = { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId, executionGeneration: 1, iterationIndex: i, retryCount: 0 };
    const t0 = s.baseTimeMs !== undefined ? new Date(s.baseTimeMs + i * 2000) : undefined;
    const t1 = s.baseTimeMs !== undefined ? new Date(s.baseTimeMs + i * 2000 + 1000) : undefined;
    const v = await insertDecisionGateVerdict(db, { gate: "C", signatureKey, evidenceHash: HASH_A, attempt: a, action: "continue", decisionSource: "tier2", providerId: "tier2-provider", sharpMode: "on", createdAt: t0 });
    await insertDecisionGateOutcome(db, { companyId: w.companyId, verdictEventId: v.id, outcomeClass: s.outcomeClass ?? "success", verification: mkVer(a, s.outcomeClass === "failure" ? "failed" : "completed"), createdAt: t1 });
  }
}

describe("P0-55a signature (#1–#4)", () => {
  it("#1–#2 deterministic key/check order, excludes prose/URLs/IDs/timestamps, rejects invalid machine strings", () => {
    const a = buildDecisionGateSignature(SIG_BASE);
    const b = buildDecisionGateSignature(Object.fromEntries(Object.entries({ ...SIG_BASE, failingCheckIds: ["freshness", "schema", "schema"] }).reverse()));
    expect(a.promotable && b.promotable && a.signatureKey === b.signatureKey).toBe(true);
    if (a.promotable) expect(a.signatureKey).toMatch(/^dg\.sig\.v1:C:[0-9a-f]{24}$/);
    const e1 = mkEvidence(mkAttempt());
    const e2 = mkEvidence(mkAttempt(), {
      toolResult: { data: { checks: [{ id: "schema", ok: false, detail: "changed prose" }] } },
      error: { code: "COLLECT_HTTP_404", message: "other https://evil.test", category: "collect_source" },
      artifacts: [{ stepId: "collect", title: "other.json", uri: "https://b.test/2", updatedAt: "2099-01-01T00:00:00Z" }],
    });
    expect(extractDecisionGateSignatureFromEnvelope({ gate: "C", evidence: e1, stepKind: "tool", workflowMode: "static_dag" }))
      .toEqual(extractDecisionGateSignatureFromEnvelope({ gate: "C", evidence: e2, stepKind: "tool", workflowMode: "static_dag" }));
    for (const bad of ["https://evil.test/x", "a\nb", "x".repeat(129), "has space"]) {
      expect(buildDecisionGateSignature({ ...SIG_BASE, errorCode: bad })).toMatchObject({ promotable: false, reasonCode: "invalid_machine_string" });
    }
    expect(buildDecisionGateSignature({ ...SIG_BASE, stepKind: "unknown" })).toMatchObject({ promotable: false, reasonCode: "invalid_step_kind" });
    expect(buildDecisionGateSignature({ ...SIG_BASE, workflowMode: "legacy" })).toMatchObject({ promotable: false, reasonCode: "invalid_workflow_mode" });
  });

  it("#3–#4 >8 failing checks never truncated & errorCode=null/none + 0 checks unclassified", () => {
    const nine = Array.from({ length: 9 }, (_, i) => `chk_${i}`);
    expect(buildDecisionGateSignature({ ...SIG_BASE, failingCheckIds: nine })).toEqual({ promotable: false, reasonCode: "too_many_failing_checks" });
    expect(buildDecisionGateSignature({ ...SIG_BASE, failingCheckIds: nine.slice(0, 8) }).promotable).toBe(true);
    expect(buildDecisionGateSignature({ ...SIG_BASE, errorCode: null, failingCheckIds: [] })).toEqual({ promotable: false, reasonCode: "unclassified_failure" });
    expect(buildDecisionGateSignature({ ...SIG_BASE, errorCode: "none", failingCheckIds: [] })).toEqual({ promotable: false, reasonCode: "unclassified_failure" });
  });
});

describe("P0-55a promotion fold (#5–#15)", () => {
  it("#5–#6 4 vs 5 samples and EWMA boundary (0.849... vs 0.85)", () => {
    expect(foldDecisionGateHistory(nPairs(4))).toMatchObject({ samples: 4, promotable: false, reasonCode: "insufficient_samples" });
    expect(foldDecisionGateHistory(nPairs(5))).toMatchObject({ samples: 5, ewma: 1, promotable: true, promotedAction: "continue" });
    expect(foldDecisionGateHistory([...mkPair({ outcomeClass: "failure" }), ...nPairs(8)]).promotable).toBe(false);
    expect(foldDecisionGateHistory([...mkPair({ outcomeClass: "failure" }), ...nPairs(9)]).promotable).toBe(true);
    const cfg = { ...DEFAULT_DECISION_GATE_PROMOTION_CONFIG, minSamples: 2, trailingWindow: 1, cooldownTier2Wins: 1 };
    const edge = [...mkPair({ outcomeClass: "failure" }), ...mkPair({ outcomeClass: "success" })];
    expect(foldDecisionGateHistory(edge, { ...cfg, alpha: 0.8499 })).toMatchObject({ ewma: 0.8499, promotable: false });
    expect(foldDecisionGateHistory(edge, { ...cfg, alpha: 0.85 })).toMatchObject({ ewma: 0.85, promotable: true });
  });

  it("#7–#9 instant demotion, 2 vs 3 Tier-2 cooldown wins, sharp win resets cooldown chain", () => {
    const base = [...nPairs(5), ...mkPair({ outcomeClass: "failure", decisionSource: "sharp" })];
    expect(foldDecisionGateHistory(base)).toMatchObject({ demoted: true, consecutiveErrors: 1, cooldownRemaining: 3, promotable: false });
    expect(foldDecisionGateHistory([...base, ...nPairs(2)])).toMatchObject({ cooldownTier2Successes: 2, cooldownRemaining: 1, promotable: false });
    expect(foldDecisionGateHistory([...base, ...nPairs(3)])).toMatchObject({ cooldownTier2Successes: 3, cooldownRemaining: 0, promotable: true });
    expect(foldDecisionGateHistory([...base, ...nPairs(3), ...mkPair({ decisionSource: "sharp" })])).toMatchObject({ cooldownRemaining: 0, promotable: true });
    expect(foldDecisionGateHistory([...base, ...nPairs(2), ...mkPair({ decisionSource: "sharp" })])).toMatchObject({ cooldownTier2Successes: 0, cooldownRemaining: 3, promotable: false });
    expect(foldDecisionGateHistory([...nPairs(4, { action: "continue" }), ...mkPair({ action: "rerun_step" })])).toMatchObject({ promotable: false, reasonCode: "non_unanimous_trailing_actions" });
  });

  it("#10–#12 isolated outcomes skip stats/trailing; pending verdict and malformed payloads block promotion", () => {
    const reasons: IsolatedOutcomeReason[] = ["shutdown_interrupted", "config_error", "cancelled", "skipped"];
    const withIso = [...nPairs(3), ...reasons.flatMap((r) => mkPair({ action: "escalate", outcomeClass: "isolated", isolatedReason: r })), ...nPairs(2)];
    expect(foldDecisionGateHistory(withIso)).toMatchObject({ samples: 5, ewma: 1, isolatedCount: 4, promotable: true, promotedAction: "continue" });
    expect(foldDecisionGateHistory([...nPairs(5), mkPair()[0]!])).toMatchObject({ pendingCount: 1, promotable: false, reasonCode: "pending_verdict" });
    expect(foldDecisionGateHistory([...nPairs(5), mkPair()[1]!])).toMatchObject({ invalidCount: 1, promotable: false, reasonCode: "invalid_history" });
    expect(foldDecisionGateHistory([...nPairs(5), { id: randomUUID(), eventType: "decision_gate_verdict", payload: { broken: true } }])).toMatchObject({ invalidCount: 1, promotable: false });
  });

  it("#13–#15 denylist, non-v1 wait/reopen_issue, and Gate C continue|rerun_step allowlist", () => {
    for (const denied of ["close", "escalate", "adopt_artifacts"] as const) {
      expect(isHardDeniedSharpAction(denied)).toBe(true);
      expect(foldDecisionGateHistory(nPairs(5, { action: denied }))).toMatchObject({ promotable: false, reasonCode: "action_hard_denied" });
    }
    for (const nonV1 of ["wait", "reopen_issue"] as const) {
      expect(isExecutableSharpActionV1("A", nonV1) || isExecutableSharpActionV1("C", nonV1)).toBe(false);
      expect(foldDecisionGateHistory(nPairs(5, { gate: "A", action: nonV1 }))).toMatchObject({ promotable: false, reasonCode: "action_not_executable_v1" });
    }
    expect(foldDecisionGateHistory(nPairs(5, { gate: "C", action: "continue" }))).toMatchObject({ promotable: true, promotedAction: "continue" });
    expect(foldDecisionGateHistory(nPairs(5, { gate: "C", action: "rerun_step" }))).toMatchObject({ promotable: true, promotedAction: "rerun_step" });
  });
});

describe("P0-55a flags & plugin invariance (#26–#28)", () => {
  it("#26–#28 canary gates sharp mode, invalid mode fails closed, thresholds clamp, evaluateDecisionGate unchanged", async () => {
    const missionId = randomUUID();
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "on");
    expect(getDecisionGateSharpMode(missionId)).toBe("off");
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", missionId);
    expect(getDecisionGateSharpMode(missionId)).toBe("on");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "BOGUS");
    expect(getDecisionGateSharpMode(missionId)).toBe("off");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MIN_SAMPLES", "999");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_COOLDOWN_WINS", "0");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_PROMOTE_EWMA", "0");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_DEMOTE_EWMA", "1.5");
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_ALPHA", "2");
    expect(getDecisionGateSharpPromotionConfig()).toEqual({ minSamples: 100, promoteEwma: 0.85, demoteEwma: 0.70, alpha: 1, cooldownTier2Wins: 1, trailingWindow: 5 });
    const ev = mkEvidence(mkAttempt());
    const slow: DecisionGateProvider = { id: "slow", decide: vi.fn(() => new Promise(() => {})) };
    const bad = { id: "bad", decide: vi.fn(async () => ({ action: "spin", reason: "x" })) } as unknown as DecisionGateProvider;
    expect((await evaluateDecisionGate({ gate: "C", evidence: ev, provider: slow, maxAttempts: 3, timeoutMs: 10 })).action).toBe("escalate");
    expect((await evaluateDecisionGate({ gate: "C", evidence: ev, provider: bad, maxAttempts: 3 })).action).toBe("escalate");
  });
});

describe("P0-55a DB ledger & orchestrator (#16–#25)", () => {
  it("#16–#21 off/shadow/on modes, fuse, availableActions array lookup, canonical conflict, DB read/write fail-closed", async () => {
    const w = await seedWorld();
    const baseA: DecisionGateCheckpointAttempt = { companyId: w.companyId, missionId: w.missionId, workflowRunId: w.workflowRunId, stepRunId: w.stepRunId, executionGeneration: 2, iterationIndex: 0, retryCount: 0 };
    const ev = mkEvidence(baseA);
    const sig = extractDecisionGateSignatureFromEnvelope({ gate: "C", evidence: ev, stepKind: "tool", workflowMode: "static_dag" });
    if (!sig.promotable) throw new Error("expected promotable");
    await seedPairs(w, sig.signatureKey, Array.from({ length: 5 }, () => ({})));
    vi.stubEnv("PAPERCLIP_CHECKPOINT_MODEL_CANARY_MISSIONS", w.missionId);
    const run = (o: { db?: DecisionGateLedgerDb; evidence?: typeof ev; provider: DecisionGateProvider; retry: number }) =>
      evaluateDecisionGateWithSharpPromotion({ db: o.db ?? db, gate: "C", evidence: o.evidence ?? ev, provider: o.provider, maxAttempts: 3, attempt: { ...baseA, retryCount: o.retry }, stepKind: "tool", workflowMode: "static_dag" });
    const closeRetry = async (retry: number, outcomeClass: DecisionGateOutcomeClass = "isolated") => {
      const [row] = await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.idempotencyKey, `dg:v1:verdict:C:${w.stepRunId}:2:0:${retry}`)));
      await insertDecisionGateOutcome(db, { companyId: w.companyId, verdictEventId: row!.id, outcomeClass, ...(outcomeClass === "isolated" ? { isolatedReason: "skipped" as const } : {}), verification: mkVer({ ...baseA, retryCount: retry }, outcomeClass === "success" ? "completed" : "skipped") });
      return row!;
    };

    // #18 off mode: Tier 2 called, zero new ledger rows
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "off");
    const pOff = mkProvider("rerun_step");
    expect((await run({ provider: pOff, retry: 0 })).action).toBe("rerun_step");
    expect(pOff.decide).toHaveBeenCalledTimes(1);
    expect(await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, w.companyId), eq(workflowTransitionEvents.layer, DECISION_GATE_LAYER)))).toHaveLength(10);

    // #19 shadow mode: Tier 2 + shadowSharpCandidate & agreement (false & true), never bypasses
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "shadow");
    const pShadowDisagree = mkProvider("rerun_step"), pShadowAgree = mkProvider("continue");
    expect((await run({ provider: pShadowDisagree, retry: 1 })).action).toBe("rerun_step");
    expect(pShadowDisagree.decide).toHaveBeenCalledTimes(1);
    expect((await closeRetry(1)).payload).toMatchObject({ decisionSource: "tier2", sharpMode: "shadow", shadowSharpCandidate: { action: "continue", samples: 5, ewma: 1, agreement: false } });
    expect((await run({ provider: pShadowAgree, retry: 7 })).action).toBe("continue");
    expect(pShadowAgree.decide).toHaveBeenCalledTimes(1);
    expect((await closeRetry(7)).payload).toMatchObject({ shadowSharpCandidate: { action: "continue", agreement: true } });

    // #16 retry fuse before bypass & #17 availableActions array lookup (ineligible prevents bypass)
    vi.stubEnv("PAPERCLIP_DECISION_GATE_SHARP_MODE", "on");
    const pFuse = mkProvider("continue");
    expect((await run({ evidence: mkEvidence(baseA, { attempts: { retryCount: 3 } }), provider: pFuse, retry: 2 })).action).toBe("escalate");
    expect(pFuse.decide).toHaveBeenCalledTimes(1);
    const pInelig = mkProvider("rerun_step");
    expect((await run({ evidence: mkEvidence(baseA, { actions: { continue: { eligible: false } } }), provider: pInelig, retry: 3 })).action).toBe("rerun_step");
    expect(pInelig.decide).toHaveBeenCalledTimes(1);
    await closeRetry(3);
    const pMissing = mkProvider("rerun_step");
    const missingEv = { ...ev, availableActions: ev.availableActions.filter((a) => a.action !== "continue") };
    expect((await run({ evidence: missingEv, provider: pMissing, retry: 8 })).action).toBe("rerun_step");
    expect(pMissing.decide).toHaveBeenCalledTimes(1);
    await closeRetry(8);

    // #20 on mode writes sharp verdict first & bypasses (0 calls); pre-existing Tier-2 row & DB write/read (#21) fail closed
    const pSharp = mkProvider("rerun_step");
    expect(await run({ provider: pSharp, retry: 4 })).toEqual({ action: "continue", reason: DECISION_GATE_SHARP_REASON, providerId: DECISION_GATE_SHARP_PROVIDER_ID, latencyMs: 0, shadow: false });
    expect(pSharp.decide).not.toHaveBeenCalled();
    expect((await closeRetry(4, "success")).payload).toMatchObject({ decisionSource: "sharp", action: "continue" });

    const pConflict = mkProvider("rerun_step");
    expect((await run({ provider: pConflict, retry: 1 })).action).toBe("rerun_step");
    expect(pConflict.decide).toHaveBeenCalledTimes(1);

    const pWriteFail = mkProvider("rerun_step");
    const writeFailDb: DecisionGateLedgerDb = { select: db.select.bind(db), insert: (() => { throw new Error("w"); }) as never };
    expect((await run({ db: writeFailDb, provider: pWriteFail, retry: 5 })).action).toBe("rerun_step");
    expect(pWriteFail.decide).toHaveBeenCalledTimes(1);

    const pReadFail = mkProvider("rerun_step");
    const readFailDb: DecisionGateLedgerDb = { select: (() => { throw new Error("r"); }) as never, insert: db.insert.bind(db) };
    expect((await run({ db: readFailDb, provider: pReadFail, retry: 6 })).action).toBe("rerun_step");
    expect(pReadFail.decide).toHaveBeenCalledTimes(1);
  });

  it("#22–#25 concurrent verdict idempotency, outcome idempotency, company isolation, and >200 bounded query", async () => {
    const wA = await seedWorld(), wB = await seedWorld();
    const dupA: DecisionGateCheckpointAttempt = { companyId: wA.companyId, missionId: wA.missionId, workflowRunId: wA.workflowRunId, stepRunId: wA.stepRunId, executionGeneration: 9, iterationIndex: 0, retryCount: 0 };
    const [r1, r2] = await Promise.all([
      insertDecisionGateVerdict(db, { gate: "C", signatureKey: SIG_KEY, evidenceHash: HASH_A, attempt: dupA, action: "continue", decisionSource: "tier2", providerId: "p1", sharpMode: "on" }),
      insertDecisionGateVerdict(db, { gate: "C", signatureKey: SIG_KEY, evidenceHash: HASH_A, attempt: dupA, action: "continue", decisionSource: "tier2", providerId: "p2", sharpMode: "on" }),
    ]);
    expect(r1.id).toBe(r2.id);
    expect([r1.created, r2.created].sort()).toEqual([false, true]);

    const ver = mkVer(dupA);
    const [o1, o2] = await Promise.all([
      insertDecisionGateOutcome(db, { companyId: wA.companyId, verdictEventId: r1.id, outcomeClass: "success", verification: ver }),
      insertDecisionGateOutcome(db, { companyId: wA.companyId, verdictEventId: r1.id, outcomeClass: "success", verification: ver }),
    ]);
    expect(o1?.id).toBe(o2?.id);
    expect(await insertDecisionGateOutcome(db, { companyId: wA.companyId, verdictEventId: randomUUID(), outcomeClass: "success", verification: ver })).toBeNull();

    const isoSig = "dg.sig.v1:C:111111111111111111111111";
    await seedPairs(wA, isoSig, Array.from({ length: 5 }, () => ({})));
    await seedPairs(wB, isoSig, [{ outcomeClass: "failure" }]);
    expect((await loadDecisionGatePromotionState(db, { companyId: wA.companyId, signatureKey: isoSig })).promotable).toBe(true);
    expect((await loadDecisionGatePromotionState(db, { companyId: wB.companyId, signatureKey: isoSig })).promotable).toBe(false);

    const bigSig = "dg.sig.v1:C:222222222222222222222222", baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    await seedPairs(wA, bigSig, [
      ...Array.from({ length: 5 }, () => ({ outcomeClass: "failure" as const, baseTimeMs: baseMs })),
      ...Array.from({ length: 100 }, () => ({ outcomeClass: "success" as const, baseTimeMs: baseMs })),
    ]);
    expect(await loadDecisionGatePromotionState(db, { companyId: wA.companyId, signatureKey: bigSig }))
      .toMatchObject({ samples: 100, successes: 100, ewma: 1, demoted: false, promotable: true, promotedAction: "continue" });
  });
});
