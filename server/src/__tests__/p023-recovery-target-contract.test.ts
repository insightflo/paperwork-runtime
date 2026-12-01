import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, createDb, heartbeatRuns, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { seedToolRecoveryScenario } from "./helpers/tool-recovery-scenario.js";
import { issueService } from "../services/issues.js";
import { ensureToolRecoveryCard } from "../services/missions/tool-recovery-card.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";
import { repairOwnerHumanRecoveryTargetLifetimes } from "../services/missions/owner-human-request-repair.js";
import type { WorkflowStep } from "../services/workflow/dag-engine.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

describe("P0-23 recoveryTarget contract", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p023-recovery-target-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await temp?.cleanup();
    roots.forEach((root) => rmSync(root, { recursive: true, force: true }));
  });

  async function evidence(companyId: string, workflowRunId: string, version: number) {
    const [terminal] = await db.insert(workflowTerminalDecisions).values({ companyId,
      workflowRunId, decidedAuthorityVersion: version, decision: "failed", policyCause: "recovery_deadline_hard",
      discoveryPath: "test", origin: "test" }).returning({ id: workflowTerminalDecisions.id });
    return JSON.stringify({ schemaVersion: 1, exhausted: true, cause: "mission_recovery_record", attemptCount: 0,
      lastFailureCause: "terminal recovery exhausted", evidenceRef: { kind: "terminal_decision", id: terminal!.id } });
  }

  async function toolWorld() {
    const s = await seedToolRecoveryScenario({ db, artifactExists: false, captureExecutionDefinitionSnapshot: true });
    roots.push(s.tempRoot);
    const [mission] = await db.select().from(missions).where(eq(missions.id, s.missionId));
    const [oversightIssue] = await db.select().from(issues).where(eq(issues.id, s.oversightIssueId));
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, s.workflowRunId));
    const [stepRun] = await db.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, s.stepRunId));
    const [definition] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run.workflowId));
    const step = (definition.stepsJson as WorkflowStep[]).find((value) => value.id === stepRun.stepId)!;
    const produce = () => ensureToolRecoveryCard(db, {}, { mission, oversightIssue, run, stepRun, step, workflowName: definition.name },
      async (tx, companyId, data) => (await tx.insert(issues).values({ ...data, companyId }).returning())[0]);
    const first = await produce();
    const ownerRunId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: ownerRunId, companyId: s.companyId, agentId: s.ownerAgentId,
      issueId: first.issue.id, status: "running" });
    await issueService(db).checkout(first.issue.id, s.ownerAgentId, ["todo"], ownerRunId);
    const target = { kind: "tool_step" as const, workflowRunId: run.id, stepRunId: stepRun.id,
      expectedAuthorityVersion: run.dispatchAuthorityVersion, expectedExecutionGeneration: stepRun.executionGeneration,
      failedDispatchRequestId: stepRun.lastDispatchRequestId };
    const actor = { actorType: "agent" as const, actorId: s.ownerAgentId, agentId: s.ownerAgentId, runId: ownerRunId };
    const submit = (recoveryTarget?: typeof target) => submitMissionOwnerDecision({ db, issueId: first.issue.id, actor, data: {
      decision: "request_input", reason: "tool recovery question", recoveryTarget,
      evidence: "terminal-diagnosis",
      humanRequest: { schemaVersion: 1, requestKey: randomUUID(), expectedCurrentLifetimeId: null },
    } });
    const validEvidence = await evidence(s.companyId, run.id, run.dispatchAuthorityVersion);
    return { s, first, produce, target, actor, validEvidence, submit };
  }

  async function submitValid(w: Awaited<ReturnType<typeof toolWorld>>) {
    return submitMissionOwnerDecision({ db, issueId: w.first.issue.id, actor: w.actor, data: {
      decision: "request_input", reason: "tool recovery question", recoveryTarget: w.target, evidence: w.validEvidence,
      humanRequest: { schemaVersion: 1, requestKey: randomUUID(), expectedCurrentLifetimeId: null },
    } });
  }

  async function nullRecoveryTarget(lifetimeId: string, decisionEventId: string) {
    const [lifetime] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, lifetimeId));
    const payload = lifetime!.payload as Record<string, unknown>;
    const submission = payload.submission as Record<string, unknown>;
    await db.update(workflowTransitionEvents).set({ payload: { ...payload, submission: { ...submission, recoveryTarget: null } } })
      .where(eq(workflowTransitionEvents.id, lifetimeId));
    const [decision] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, decisionEventId));
    await db.update(workflowTransitionEvents).set({ payload: { ...(decision!.payload as Record<string, unknown>), recoveryTarget: null } })
      .where(eq(workflowTransitionEvents.id, decisionEventId));
  }
  const repair = (companyId: string, missionId: string) => db.transaction((tx) =>
    repairOwnerHumanRecoveryTargetLifetimes(tx, { companyId, missionId }));

  it("rejects a tool-step human submit without recoveryTarget with 422", async () => {
    const w = await toolWorld();
    await expect(submitMissionOwnerDecision({ db, issueId: w.first.issue.id, actor: w.actor, data: {
      decision: "request_input", reason: "missing target", evidence: w.validEvidence,
      humanRequest: { schemaVersion: 1, requestKey: randomUUID(), expectedCurrentLifetimeId: null },
    } })).rejects.toMatchObject({ status: 422, details: expect.objectContaining({ code: "owner_human_recovery_target_invalid" }) });
  });

  it("renews after a valid submit and repairs one malformed lifetime idempotently", async () => {
    const w = await toolWorld();
    const submitted = await submitValid(w);
    await nullRecoveryTarget(submitted.lifetimeId!, submitted.eventId);
    expect(await repair(w.s.companyId, w.s.missionId)).toMatchObject({ scanned: 1, repaired: 1, withdrawn: 0 });
    const [repairedRow] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, submitted.lifetimeId!));
    expect((repairedRow!.payload as Record<string, unknown>).submission).toMatchObject({ recoveryTarget: w.target });
    expect(await repair(w.s.companyId, w.s.missionId)).toMatchObject({ scanned: 0, repaired: 0, withdrawn: 0 });
    const [again] = await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.id, submitted.lifetimeId!));
    expect(again).toEqual(repairedRow);
    await issueService(db).update(w.first.issue.id, { status: "done" });
    const renewed = await w.produce();
    expect(renewed.created).toBe(true);
    expect(renewed.issue.id).not.toBe(w.first.issue.id);
  });

  it("settles an unrepairable malformed lifetime by withdrawing its card once", async () => {
    const w = await toolWorld();
    const submitted = await submitValid(w);
    await nullRecoveryTarget(submitted.lifetimeId!, submitted.eventId);
    await db.delete(workflowStepRuns).where(eq(workflowStepRuns.id, w.s.stepRunId));
    expect(await repair(w.s.companyId, w.s.missionId)).toMatchObject({ scanned: 1, repaired: 0, withdrawn: 1 });
    expect(await repair(w.s.companyId, w.s.missionId)).toMatchObject({ scanned: 1, repaired: 0, withdrawn: 0 });
    const pointer = (await db.select().from(workflowTransitionEvents).where(eq(workflowTransitionEvents.companyId, w.s.companyId)))
      .find((row) => row.eventType === "owner_human_current_v1");
    expect(pointer!.payload).toMatchObject({ recoveryNeeded: false, closure: { reason: "unrepairable" } });
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.s.companyId));
    expect(cards.filter((card) => card.status === "pending")).toHaveLength(0);
    expect(cards.some((card) => card.status === "cancelled")).toBe(true);
    const audit = await db.select().from(activityLog).where(eq(activityLog.companyId, w.s.companyId));
    expect(audit.some((row) => row.action === "owner_human.recovery_target_repair_sweep"
      && (row.details as Record<string, unknown>).withdrawn === 1)).toBe(true);
  });

});
