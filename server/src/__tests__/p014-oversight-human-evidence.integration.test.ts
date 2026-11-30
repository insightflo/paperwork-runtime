import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issues, missions,
  operatorDecisions, toolDefinitions, workflowDefinitions, workflowRuns, workflowStepRuns,
  workflowRunDefinitions, workflowTerminalDecisions, workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { createWorkflowRunWithDefinition } from "../services/workflow/workflow-run-create.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
type TestDb = ReturnType<typeof createDb>;

function retryEvidence(target: { workflowRunId: string; stepRunId: string; executionGeneration: number }, attemptCount = 2) {
  return {
    schemaVersion: 1, exhausted: true, cause: "retry_exhausted", attemptCount,
    lastFailureCause: "provider timeout remained after bounded retries",
    attempts: [
      { action: "retry", outcome: "failed", cause: "provider timeout" },
      { action: "retry", outcome: "failed", cause: "provider timeout" },
    ].slice(0, attemptCount),
    target,
  };
}
function grantEvidence(target: { workflowRunId: string; stepRunId: string; executionGeneration: number }) {
  return {
    schemaVersion: 1, exhausted: true, cause: "missing_tool_grant", attemptCount: 0,
    lastFailureCause: 'Workflow tool "generate-image" is not granted to agent "Main Executor".',
    humanRequiredCause: { kind: "missing_tool_grant", toolName: "generate-image", agentName: "Main Executor" },
    target,
  };
}
function inputEvidence(runId: string, inputName = "customer_csv") {
  return {
    schemaVersion: 1, exhausted: true, cause: "missing_external_input", attemptCount: 0,
    lastFailureCause: "customer CSV export is unavailable inside the runtime",
    humanRequiredCause: { kind: "missing_external_input", inputName },
    evidenceRef: { kind: "failed_run", id: runId },
  };
}
function diagnosisEvidence(id: string) {
  return {
    schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 0,
    lastFailureCause: "the run terminal diagnosis records exhaustion of bounded recovery",
    evidenceRef: { kind: "terminal_decision", id },
  };
}

describe("P0-14 owner human-card admission contract (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p014-human-evidence-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.delete(operatorDecisions); await db.delete(activityLog); await db.delete(agentWakeupRequests);
    await db.delete(workflowTransitionEvents); await db.delete(workflowTerminalDecisions);
    await db.delete(workflowStepRuns); await db.delete(workflowRunDefinitions); await db.delete(workflowRuns); await db.delete(workflowDefinitions);
    await db.delete(toolDefinitions); await db.delete(heartbeatRuns); await db.delete(issues);
    await db.delete(missions); await db.delete(agents); await db.delete(companies);
  });
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await temp.cleanup(); });

  async function seed(options: {
    ownerAction?: boolean; runStatus?: string; stepStatus?: string | null; retryCount?: number;
    toolNames?: string[]; runInputs?: unknown[]; runMetadata?: Record<string, unknown>; maxRetries?: number; stepMetadata?: Record<string, unknown>;
  } = {}) {
    const companyId = randomUUID(), ownerId = randomUUID(), missionId = randomUUID();
    const issueId = randomUUID(), heartbeatRunId = randomUUID();
    const workflowId = randomUUID(), workflowRunId = randomUUID();
    const ownerAction = options.ownerAction === true, oversightId = ownerAction ? randomUUID() : issueId;
    await db.insert(companies).values({ id: companyId, name: "EvidenceCo", issuePrefix: `EV${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: ownerId, companyId, name: "Main Executor", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: ownerId, title: "Evidence mission", status: "active" });
    if (ownerAction) await db.insert(issues).values({ id: oversightId, companyId, missionId, title: "[OVERSIGHT] Evidence mission", status: "in_progress", originKind: "mission_main_executor_oversight", assigneeAgentId: ownerId });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: ownerAction ? "[Owner Action] Evidence mission" : "[OVERSIGHT] Evidence mission", status: "in_progress", originKind: ownerAction ? "mission_main_executor_unblock" : "mission_main_executor_oversight", originId: ownerAction ? oversightId : null, assigneeAgentId: ownerId });
    await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId, agentId: ownerId, issueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: heartbeatRunId }).where(eq(issues.id, issueId));
    const toolNames = options.toolNames ?? ["collect"];
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "EvidenceWF", stepsJson: [{ id: "collect", type: "tool", toolNames, dependencies: [], onFailure: "retry", maxRetries: options.maxRetries ?? 2 }], runInputs: options.runInputs ?? [] });
    await createWorkflowRunWithDefinition(db, { workflowId, companyId, missionId, triggeredBy: "test", metadata: options.runMetadata ?? {} }, workflowRunId);
    await db.update(workflowRuns).set({ status: options.runStatus ?? "failed" }).where(eq(workflowRuns.id, workflowRunId));
    let stepRunId: string | null = null;
    if (options.stepStatus !== null) {
      const [step] = await db.insert(workflowStepRuns).values({
        workflowRunId, stepId: "collect", status: options.stepStatus ?? "failed", retryCount: options.retryCount ?? 0,
        executionGeneration: 3,
        metadata: options.stepMetadata ?? ((options.retryCount ?? 0) > 0
          ? { toolResult: { success: false, failure: { schemaVersion: 1, code: "timeout", retryability: "transient" } } }
          : {}),
      }).returning({ id: workflowStepRuns.id });
      stepRunId = step!.id;
    }
    return { companyId, ownerId, missionId, oversightId, issueId, heartbeatRunId, workflowId, workflowRunId, stepRunId };
  }
  const submit = (s: { issueId: string; ownerId: string; heartbeatRunId: string }, data: Record<string, unknown>) => submitMissionOwnerDecision({
    db, issueId: s.issueId, actor: { actorType: "agent", actorId: s.ownerId, agentId: s.ownerId, runId: s.heartbeatRunId }, data: data as never,
  });
  const targetOf = (s: { workflowRunId: string; stepRunId: string | null }) => ({ workflowRunId: s.workflowRunId, stepRunId: s.stepRunId!, executionGeneration: 3 });
  async function expectNoHumanSideEffects(companyId: string, issueId: string) {
    expect(await db.select().from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.issueId, issueId), eq(workflowTransitionEvents.eventType, "mission_owner_decision")))).toEqual([]);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId))).toEqual([]);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId))).toEqual([]);
  }
  async function terminalDecision(s: { companyId: string; workflowRunId: string }) {
    const [row] = await db.insert(workflowTerminalDecisions).values({
      companyId: s.companyId, workflowRunId: s.workflowRunId, decidedAuthorityVersion: 0,
      decision: "failed", policyCause: "recovery_deadline_hard", discoveryPath: "test", origin: "test",
    }).returning({ id: workflowTerminalDecisions.id });
    return row!.id;
  }

  it("owner-action request_input: failed run without evidence gets rework guidance; validated exhaustion evidence is accepted", async () => {
    const s = await seed({ ownerAction: true, retryCount: 2 });
    await expect(submit(s, { decision: "request_input", reason: "The mission is blocked.", nextAction: "Operator decides." })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ admissionCauseCode: "EVIDENCE_REQUIRED", guidance: expect.stringContaining("structured schemaVersion 1 evidence is required") }),
    });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
    const result = await submit(s, {
      decision: "request_input", reason: "The provider failure persisted after bounded recovery.",
      nextAction: "Choose whether to replace the provider or cancel the mission.", evidence: retryEvidence(targetOf(s)),
    });
    expect(result.operatorDecisionId).toBeTruthy();
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, s.companyId))).toHaveLength(1);
  });

  it("failed run with no failed step run is still rework-capable", async () => {
    const s = await seed({ stepStatus: null });
    await expect(submit(s, { decision: "escalate", reason: "Blocked.", nextAction: "Decide." })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ admissionCauseCode: "EVIDENCE_REQUIRED", guidance: expect.stringContaining("structured schemaVersion 1 evidence is required") }),
    });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
  });

  it("defers a bare ask while recovery is in flight on the current latest run", async () => {
    const s = await seed({ runStatus: "running", stepStatus: "running" });
    await expect(submit(s, { decision: "request_input", reason: "Need human input." })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "mission_rework_in_progress", admissionCauseCode: "IN_FLIGHT_RECOVERY" }),
    });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
  });

  it("oversight mission-only self-authored attempts are rejected; a loadable terminal diagnosis reference is accepted", async () => {
    const s = await seed({ retryCount: 2 });
    const selfAuthored = { schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 2, lastFailureCause: "I tried twice" };
    await expect(submit(s, { decision: "request_input", reason: "Need human input.", evidence: selfAuthored })).rejects.toMatchObject({ status: 422 });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
    const diagnosisId = await terminalDecision(s);
    const result = await submit(s, { decision: "request_input", reason: "Terminal diagnosis requires a human choice.", nextAction: "Choose recovery or cancellation.", evidence: diagnosisEvidence(diagnosisId) });
    expect(result.operatorDecisionId).toBeTruthy();
  });

  it("forged attemptCount contradicting durable retry facts is rejected without side effects", async () => {
    const s = await seed({ retryCount: 0 });
    await expect(submit(s, { decision: "request_input", reason: "Retries are exhausted.", evidence: retryEvidence(targetOf(s)) })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ guidance: expect.stringContaining("durable retry facts") }),
    });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
  });

  it("older failed-run evidence is stale after a newer completed run and does not block a validated current missing grant", async () => {
    const s = await seed({ runStatus: "completed", stepStatus: "completed", toolNames: ["generate-image"] });
    const olderRunId = randomUUID();
    await db.insert(workflowRuns).values({ id: olderRunId, companyId: s.companyId, missionId: s.missionId, workflowId: s.workflowId, status: "failed", triggeredBy: "test", createdAt: new Date(Date.now() - 60_000) });
    const stale = retryEvidence({ workflowRunId: olderRunId, stepRunId: randomUUID(), executionGeneration: 0 });
    await expect(submit(s, { decision: "request_input", reason: "Old run failed.", evidence: stale })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ admissionCauseCode: "EVIDENCE_MISMATCH" }),
    });
    await db.insert(toolDefinitions).values({ companyId: s.companyId, name: "generate-image", adapterType: "http", inputSchema: {}, adapterConfig: {} });
    const accepted = await submit(s, { decision: "escalate", reason: "The current step requires a missing grant.", nextAction: "Grant the tool.", evidence: grantEvidence(targetOf(s)) });
    expect(accepted.operatorDecisionId).toBeTruthy();
  });

  it("evidence from a sibling run is rejected even when its rows are real", async () => {
    const s = await seed({ retryCount: 2 });
    const siblingRunId = randomUUID();
    await db.insert(workflowRuns).values({ id: siblingRunId, companyId: s.companyId, missionId: s.missionId, workflowId: s.workflowId, status: "failed", triggeredBy: "test", createdAt: new Date(Date.now() - 60_000) });
    const [siblingStep] = await db.insert(workflowStepRuns).values({ workflowRunId: siblingRunId, stepId: "collect", status: "failed", retryCount: 2, executionGeneration: 3, metadata: {} }).returning({ id: workflowStepRuns.id });
    const sibling = retryEvidence({ workflowRunId: siblingRunId, stepRunId: siblingStep!.id, executionGeneration: 3 });
    await expect(submit(s, { decision: "request_input", reason: "A sibling failed.", evidence: sibling })).rejects.toMatchObject({ status: 422 });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
  });

  it("validated missing grant and authoritatively absent external input are accepted without retries", async () => {
    const grantSeed = await seed({ toolNames: ["generate-image"] });
    await db.insert(toolDefinitions).values({ companyId: grantSeed.companyId, name: "generate-image", adapterType: "http", inputSchema: {}, adapterConfig: {} });
    const grant = await submit(grantSeed, {
      decision: "escalate", reason: 'Workflow tool "generate-image" is not granted to agent "Main Executor".',
      nextAction: 'Grant "generate-image" to "Main Executor" or cancel the mission.', evidence: grantEvidence(targetOf(grantSeed)),
    });
    expect(grant.operatorDecisionId).toBeTruthy();

    const inputSeed = await seed({ runInputs: [{ key: "customer_csv", label: "Customer CSV", required: true }] });
    const input = await submit(inputSeed, {
      decision: "request_input", reason: "The runtime cannot obtain the customer CSV export.",
      nextAction: "Upload the customer CSV export or provide its approved location.", evidence: inputEvidence(inputSeed.workflowRunId),
    });
    expect(input.operatorDecisionId).toBeTruthy();
  });

  it("missing external input without an authoritative declaration is rejected with the contract-gap guidance", async () => {
    const s = await seed();
    await expect(submit(s, { decision: "request_input", reason: "Input missing.", evidence: inputEvidence(s.workflowRunId) })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ guidance: expect.stringContaining("frozen launch contract has no workflow runInputs declaration") }),
    });
    await expectNoHumanSideEffects(s.companyId, s.issueId);
  });

  it("uses the frozen launch input contract after the live definition is edited", async () => {
    const frozen = await seed({ runInputs: [{ key: "customer_csv", label: "Customer CSV", required: true }] });
    await db.update(workflowDefinitions).set({ runInputs: [] }).where(eq(workflowDefinitions.id, frozen.workflowId));
    const accepted = await submit(frozen, { decision: "request_input", reason: "The customer CSV is unavailable.",
      nextAction: "Upload the customer CSV.", evidence: inputEvidence(frozen.workflowRunId) });
    expect(accepted.operatorDecisionId).toBeTruthy();

    const narrowed = await seed({ runInputs: [{ key: "customer_csv", label: "Customer CSV", required: true }] });
    await db.update(workflowDefinitions).set({ runInputs: [
      { key: "customer_csv", label: "Customer CSV", required: true },
      { key: "late_input", label: "Late input", required: true },
    ] }).where(eq(workflowDefinitions.id, narrowed.workflowId));
    await expect(submit(narrowed, { decision: "request_input", reason: "The late input is unavailable.",
      evidence: inputEvidence(narrowed.workflowRunId, "late_input") })).rejects.toMatchObject({
      status: 422, details: expect.objectContaining({ guidance: expect.stringContaining('frozen launch contract has no workflow runInputs declaration for "late_input"') }),
    });
  });

  it("rejects explicit targets contradicting the current run for O and X evidence", async () => {
    const inputSeed = await seed({ runInputs: [{ key: "customer_csv", label: "Customer CSV", required: true }] });
    const wrongRunInput = { ...inputEvidence(inputSeed.workflowRunId), target: { workflowRunId: randomUUID() } };
    await expect(submit(inputSeed, { decision: "request_input", reason: "Input missing.", evidence: wrongRunInput })).rejects.toMatchObject({
      status: 422, details: expect.objectContaining({ admissionCauseCode: "EVIDENCE_MISMATCH" }),
    });
    const diagnosisSeed = await seed({ retryCount: 2 });
    const diagnosisId = await terminalDecision(diagnosisSeed);
    const wrongRunDiagnosis = { ...diagnosisEvidence(diagnosisId), target: { workflowRunId: randomUUID() } };
    await expect(submit(diagnosisSeed, { decision: "request_input", reason: "Diagnosis requires input.", evidence: wrongRunDiagnosis })).rejects.toMatchObject({
      status: 422, details: expect.objectContaining({ admissionCauseCode: "EVIDENCE_MISMATCH" }),
    });
  });

  it("does not retry a typed permanent input-contract failure while typed transient failures stay capped at two", async () => {
    const configured = await seed({ toolNames: ["input-validation"], maxRetries: 5, retryCount: 2,
      stepMetadata: { toolResult: { success: false, failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent" } } } });
    await expect(submit(configured, { decision: "request_input", reason: "Retries exhausted.", evidence: retryEvidence(targetOf(configured)) })).rejects.toMatchObject({
      status: 422, details: expect.objectContaining({ guidance: expect.stringContaining("has not reached its retry ceiling of 0") }),
    });
    const transient = await seed({ toolNames: ["fetch"], maxRetries: 5, retryCount: 2,
      stepMetadata: { toolResult: { success: false, error: "provider request timed out", failure: { schemaVersion: 1, code: "timeout", retryability: "transient" } } } });
    const accepted = await submit(transient, { decision: "request_input", reason: "Retries exhausted.", nextAction: "Choose recovery.",
      evidence: retryEvidence(targetOf(transient)) });
    expect(accepted.operatorDecisionId).toBeTruthy();
  });

  it("exact replay returns the same committed decision and card", async () => {
    const s = await seed({ retryCount: 2 });
    const payload = { decision: "request_input", reason: "Retries exhausted.", nextAction: "Operator chooses.", evidence: retryEvidence(targetOf(s)) };
    const first = await submit(s, payload);
    const replay = await submit(s, payload);
    expect(replay.eventId).toBe(first.eventId);
    expect(replay.operatorDecisionId).toBe(first.operatorDecisionId);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, s.companyId))).toHaveLength(1);
  });
});
