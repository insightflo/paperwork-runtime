import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, issues, missions, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowTransitionEvents } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

describe("N5 durable post-resolve suppression", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("n5-suppression-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  it("suppresses an identical re-issue for ten minutes after resolve but allows a new failure fingerprint", async () => {
    const companyId = randomUUID(), missionId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "N5", issuePrefix: randomUUID() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "N5", status: "active" });
    const sourceIssueId = randomUUID();
    await db.insert(issues).values([
      { id: sourceIssueId, companyId, missionId, title: "oversight", status: "blocked", assigneeAgentId: agentId,
        originKind: "mission_main_executor_oversight" },
      { id: issueId, companyId, missionId, title: "anchor", status: "todo", assigneeAgentId: agentId,
        originKind: "mission_main_executor_unblock", originId: sourceIssueId },
    ]);
    const [definition] = await db.insert(workflowDefinitions).values({ companyId, name: "N5 flow" }).returning();
    const runOneId = randomUUID(), runTwoId = randomUUID();
    await db.insert(workflowRuns).values([runOneId, runTwoId].map((id) => ({ id, workflowId: definition!.id,
      companyId, missionId, triggeredBy: "test", status: "failed" as const })));
    const spec = (workflowRunId: string) => {
      const decisionEventId = randomUUID();
      return { input: buildMissionOwnerHumanInputDecisionCard({
        companyId, missionId, decisionEventId, decision: "escalate", ownerActionIssueId: issueId,
        ownerActionIssueStatus: "todo", requestedByAgentId: agentId, reason: "same failure", workflowRunId,
      }), decisionEventId };
    };
    const bindTerminalEvent = async (decisionEventId: string, workflowRunId: string) => db.insert(workflowTransitionEvents).values({
      id: decisionEventId, companyId, missionId, issueId, workflowRunId, eventType: "terminal_mission_human_operator_report",
      layer: "workflow_validation", reason: "terminal_mission_no_continuation",
      reasonCode: "terminal_mission_human_operator_report", decision: "escalate", correlationId: issueId,
      payload: { ownerActionIssueId: issueId, workflowRunId, status: "reported" },
    });
    const firstBuild = spec(runOneId);
    await bindTerminalEvent(firstBuild.decisionEventId, runOneId);
    const firstInput = firstBuild.input;
    firstInput.sourceContext.targetSnapshot = { issueId, issueStatus: "todo", workflowRunId: runOneId };
    const first = await operatorDecisionWriteService(db).create(companyId, firstInput, { type: "agent", id: agentId });
    await operatorDecisionWriteService(db).resolve(first.decision.id,
      { actionId: "approve", selectedOptionIds: ["approve"], comment: "done" }, "board");
    const sameBuild = spec(runOneId);
    await bindTerminalEvent(sameBuild.decisionEventId, runOneId);
    const same = sameBuild.input;
    same.sourceContext.targetSnapshot = { issueId, issueStatus: "todo", workflowRunId: runOneId };
    const suppressed = await operatorDecisionWriteService(db).create(companyId, same, { type: "agent", id: agentId });
    expect(suppressed).toMatchObject({ replayed: true });
    expect(suppressed.decision.id).toBe(first.decision.id);
    const freshBuild = spec(runTwoId);
    await bindTerminalEvent(freshBuild.decisionEventId, runTwoId);
    const fresh = freshBuild.input;
    fresh.sourceContext.targetSnapshot = { issueId, issueStatus: "todo", workflowRunId: runTwoId };
    const admitted = await operatorDecisionWriteService(db).create(companyId, fresh, { type: "agent", id: agentId });
    expect(admitted).toMatchObject({ replayed: false });
    expect(admitted.decision.id).not.toBe(first.decision.id);
    expect((await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId)))
      .filter((row) => row.status === "pending")).toHaveLength(1);
  });
});
