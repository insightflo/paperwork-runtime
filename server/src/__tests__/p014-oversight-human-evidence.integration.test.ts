import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { submitMissionOwnerDecision } from "../services/missions/mission-owner-recovery-agent-api.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

type TestDb = ReturnType<typeof createDb>;

function exhaustedEvidence() {
  return ({
    schemaVersion: 1,
    exhausted: true,
    attemptCount: 2,
    lastFailureCause: "provider timeout remained after two bounded retries",
    attempts: [
      { action: "retry", outcome: "failed", cause: "provider timeout" },
      { action: "rework", outcome: "failed", cause: "provider timeout" },
    ],
  });
}

function grantEvidence() {
  return ({
    schemaVersion: 1,
    exhausted: true,
    attemptCount: 0,
    lastFailureCause: 'Workflow tool "generate-image" is not granted to agent "Main Executor".',
    humanRequiredCause: {
      kind: "missing_tool_grant",
      toolName: "generate-image",
      agentName: "Main Executor",
    },
  });
}

function externalInputEvidence() {
  return ({
    schemaVersion: 1,
    exhausted: true,
    attemptCount: 0,
    lastFailureCause: "customer CSV export is unavailable inside the runtime",
    humanRequiredCause: {
      kind: "missing_external_input",
      inputName: "customer CSV export",
    },
  });
}

describe("P0-14 oversight human-card evidence gate (isolated Postgres)", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("p014-human-evidence-");
    db = createDb(temp.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(activityLog);
    await db.delete(workflowTransitionEvents);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await temp.cleanup(); });

  async function seed(failedRun: boolean) {
    const companyId = randomUUID();
    const ownerId = randomUUID();
    const missionId = randomUUID();
    const issueId = randomUUID();
    const heartbeatRunId = randomUUID();
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "EvidenceCo", issuePrefix: `EV${companyId.slice(0, 6)}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: ownerId, companyId, name: "Main Executor", role: "operator", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: ownerId, title: "Evidence mission", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: "[OVERSIGHT] Evidence mission", status: "in_progress", originKind: "mission_main_executor_oversight", assigneeAgentId: ownerId });
    await db.insert(heartbeatRuns).values({ id: heartbeatRunId, companyId, agentId: ownerId, issueId, status: "running" });
    await db.update(issues).set({ checkoutRunId: heartbeatRunId }).where(eq(issues.id, issueId));
    await db.insert(workflowDefinitions).values({ id: workflowId, companyId, name: "EvidenceWF", stepsJson: [{ id: "collect", type: "tool", toolNames: ["collect"], dependencies: [] }] });
    await db.insert(workflowRuns).values({ id: workflowRunId, companyId, missionId, workflowId, status: failedRun ? "failed" : "running", triggeredBy: "test" });
    await db.insert(workflowStepRuns).values({ workflowRunId, stepId: "collect", status: failedRun ? "failed" : "running", metadata: {} });
    return { companyId, ownerId, missionId, issueId, heartbeatRunId, workflowRunId };
  }

  const submit = (s: Awaited<ReturnType<typeof seed>>, data: Record<string, unknown>) => submitMissionOwnerDecision({
    db,
    issueId: s.issueId,
    actor: { actorType: "agent", actorId: s.ownerId, agentId: s.ownerId, runId: s.heartbeatRunId },
    data: data as never,
  });

  it("rejects request_input on a failed rework-capable run when exhaustion evidence is absent", async () => {
    const s = await seed(true);
    await expect(submit(s, {
      decision: "request_input",
      reason: "The mission is blocked.",
      nextAction: "Operator decides.",
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "owner_human_resolution_evidence_required" }),
    });
    expect(await db.select().from(workflowTransitionEvents).where(and(
      eq(workflowTransitionEvents.issueId, s.issueId),
      eq(workflowTransitionEvents.eventType, "mission_owner_decision"),
    ))).toEqual([]);
    expect(await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, s.companyId))).toEqual([]);
  });

  it("accepts request_input on a failed run when structured exhausted-attempt evidence is present", async () => {
    const s = await seed(true);
    const result = await submit(s, {
      decision: "request_input",
      reason: "The provider failure persisted after bounded recovery.",
      nextAction: "Choose whether to replace the provider or cancel the mission.",
      evidence: exhaustedEvidence(),
    });
    expect(result.submission.decision).toBe("request_input");
    expect(result.operatorDecisionId).toBeTruthy();
    const cards = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, s.companyId));
    expect(cards).toHaveLength(1);
  });

  it("accepts a diagnosed missing-tool-grant ask without retry attempts and never treats it as auto-remediable", async () => {
    const s = await seed(true);
    const result = await submit(s, {
      decision: "escalate",
      reason: 'Workflow tool "generate-image" is not granted to agent "Main Executor".',
      nextAction: 'Grant "generate-image" to "Main Executor" or cancel the image-producing mission.',
      evidence: grantEvidence(),
    });
    expect(result.submission.decision).toBe("escalate");
    expect(result.operatorDecisionId).toBeTruthy();
  });

  it("accepts a diagnosed missing external input request without fabrication-prone retry attempts", async () => {
    const s = await seed(true);
    const result = await submit(s, {
      decision: "request_input",
      reason: "The runtime cannot obtain the customer CSV export.",
      nextAction: "Upload the customer CSV export or provide its approved location.",
      evidence: externalInputEvidence(),
    });
    expect(result.submission.decision).toBe("request_input");
    expect(result.operatorDecisionId).toBeTruthy();
  });

  it("still rejects an actively running rework step even when evidence claims exhaustion", async () => {
    const s = await seed(false);
    await expect(submit(s, {
      decision: "request_input",
      reason: "The mission is blocked.",
      nextAction: "Operator decides.",
      evidence: exhaustedEvidence(),
    })).rejects.toMatchObject({
      status: 422,
      details: expect.objectContaining({ code: "mission_rework_in_progress" }),
    });
  });
});
