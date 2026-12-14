import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, agentWakeupRequests, companies, createDb, heartbeatRuns,
  issueComments, issues, missions, operatorDecisions, workflowDefinitions,
  workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { missionService } from "../services/missions.js";
import { emitTerminalMissionHumanOperatorReport } from "../services/missions/terminal-mission-human-operator-alert.js";
import { HUMAN_OPERATOR_REQUEST_ACTION } from "../services/missions/human-operator-alert-events.js";
import { MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE } from "../services/missions/mission-owner-human-input-card.js";
import { resolveTerminalReportAnchor } from "../services/missions/terminal-report-anchor.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping terminal report oversight fallback tests: ${support.reason ?? "unsupported"}`);

const REPORT_EVENT_TYPE = "terminal_mission_human_operator_report";

describeDb("terminal report oversight fallback", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("terminal-report-oversight-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(operatorDecisions);
    await db.delete(workflowTransitionEvents);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedBase() {
    const ids = {
      companyId: randomUUID(), ownerAgentId: randomUUID(), workerAgentId: randomUUID(), missionId: randomUUID(),
    };
    await db.insert(companies).values({
      id: ids.companyId, name: "Fallback Co", issuePrefix: randomUUID(), requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values([
      { id: ids.ownerAgentId, companyId: ids.companyId, name: "Owner", status: "active" },
      { id: ids.workerAgentId, companyId: ids.companyId, name: "Worker", status: "active" },
    ]);
    await db.insert(missions).values({
      id: ids.missionId, companyId: ids.companyId, ownerAgentId: ids.ownerAgentId, title: "Fallback mission", status: "active",
    });
    return ids;
  }
  type Base = Awaited<ReturnType<typeof seedBase>>;

  async function insertIssue(base: Base, over: Partial<typeof issues.$inferInsert> & Pick<typeof issues.$inferInsert, "title" | "status">) {
    const [row] = await db.insert(issues).values({
      id: randomUUID(), companyId: base.companyId, missionId: base.missionId,
      assigneeAgentId: base.ownerAgentId, ...over,
    }).returning();
    return row;
  }

  const emitReport = (base: Base, issue: typeof issues.$inferSelect, sourceIssueId?: string | null) =>
    emitTerminalMissionHumanOperatorReport(db, {
      issue, sourceIssueId,
      expectedCompanyId: base.companyId,
      expectedMissionId: base.missionId,
      missionTitle: "Fallback mission",
      sourceIssueIdentifier: null,
      workflowRunId: null,
      failedRuns: [{ id: randomUUID(), status: "failed", errorCode: "process_lost" }],
    });

  const humanCards = (base: Base) => db.select().from(operatorDecisions).where(and(
    eq(operatorDecisions.companyId, base.companyId),
    eq(operatorDecisions.sourceType, MISSION_OWNER_HUMAN_INPUT_SOURCE_TYPE),
  ));
  const requestActivity = (base: Base, issueId: string) => db.select().from(activityLog).where(and(
    eq(activityLog.companyId, base.companyId),
    eq(activityLog.action, HUMAN_OPERATOR_REQUEST_ACTION),
    eq(activityLog.entityId, issueId),
  )).then((rows) => rows[0] ?? null);
  const evidenceHrefs = (card: typeof operatorDecisions.$inferSelect | undefined) => {
    const definition = card?.definition as { humanReview?: { evidence?: Array<{ href?: string }> } } | undefined;
    return definition?.humanReview?.evidence?.map((item) => item.href) ?? [];
  };

  it("anchors a terminal report card on open oversight while preserving the unblock source", async () => {
    const base = await seedBase();
    const source = await insertIssue(base, {
      title: "Done source", status: "done", assigneeAgentId: base.workerAgentId, originKind: "workflow_execution",
    });
    const ownerAction = await insertIssue(base, {
      title: "[Unblock] done source", status: "done", originKind: "mission_main_executor_unblock", originId: source.id,
    });
    const oversight = await insertIssue(base, {
      title: "[OVERSIGHT] Fallback mission", status: "todo", originKind: "mission_main_executor_oversight", originId: null,
    });
    const definitionId = randomUUID();
    const workflowRunId = randomUUID();
    await db.insert(workflowDefinitions).values({
      id: definitionId, companyId: base.companyId, name: "terminal workflow",
      stepsJson: [{ id: "inspection", name: "Independent inspection", dependencies: [] }],
    });
    await db.insert(workflowRuns).values({
      id: workflowRunId, workflowId: definitionId, companyId: base.companyId, missionId: base.missionId,
      status: "failed", triggeredBy: "system", completedAt: new Date("2026-07-01T00:08:00.000Z"),
    });
    await db.insert(workflowStepRuns).values({
      id: randomUUID(), workflowRunId, stepId: "inspection", issueId: source.id, status: "failed",
    });

    const result = await missionService(db).runMainExecutorSupervision({
      missionId: base.missionId, staleAfterMinutes: 1, now: new Date("2026-07-01T00:10:00.000Z"),
    });
    expect(result.findings).toEqual(expect.arrayContaining([expect.stringContaining("terminal_mission_human_operator_request_emitted")]));

    const [report] = await db.select().from(workflowTransitionEvents)
      .where(eq(workflowTransitionEvents.eventType, REPORT_EVENT_TYPE));
    expect(report).toMatchObject({ issueId: oversight.id, correlationId: oversight.id, workflowRunId });
    const cards = await humanCards(base);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ issueId: oversight.id, status: "pending" });
    expect(evidenceHrefs(cards[0])).toContain(`/issues/${source.id}`);
    const activity = await requestActivity(base, oversight.id);
    expect((activity?.details as { sourceIssueId?: string } | null)?.sourceIssueId).toBe(source.id);
    expect(ownerAction.status).toBe("done");
  });

  it("does not turn a mission-id oversight origin into the terminal report source", async () => {
    const base = await seedBase();
    const oversight = await insertIssue(base, {
      title: "[OVERSIGHT] Fallback mission", status: "todo", originKind: "mission_main_executor_oversight", originId: base.missionId,
    });
    const result = await emitReport(base, oversight);
    expect(result).toMatchObject({ emitted: true, card: { ensured: true, reason: "card-created" } });
    const activity = await requestActivity(base, oversight.id);
    expect(activity?.details).not.toHaveProperty("sourceIssueId");
    const cards = await humanCards(base);
    expect(cards).toHaveLength(1);
    expect(evidenceHrefs(cards[0])).not.toContain(`/issues/${base.missionId}`);
  });

  it("rejects an oversight anchor outside the expected company and mission scope", async () => {
    const expected = await seedBase();
    const other = await seedBase();
    const foreignOversight = await insertIssue(other, {
      title: "[OVERSIGHT] other mission", status: "todo", originKind: "mission_main_executor_oversight", originId: null,
    });
    await expect(emitReport(expected, foreignOversight)).rejects.toThrow("terminal-mission-human-operator-scope-mismatch");
    expect(await humanCards(expected)).toHaveLength(0);
  });

  it("keeps the terminal-anchor card skip when owner action and oversight are both done", async () => {
    const base = await seedBase();
    const source = await insertIssue(base, { title: "Done source", status: "done", assigneeAgentId: base.workerAgentId });
    const ownerAction = await insertIssue(base, {
      title: "[Unblock] done source", status: "done", originKind: "mission_main_executor_unblock", originId: source.id,
    });
    const oversight = await insertIssue(base, {
      title: "[OVERSIGHT] done", status: "done", originKind: "mission_main_executor_oversight", originId: null,
    });
    const anchor = resolveTerminalReportAnchor({ ownerAction, oversightIssue: oversight });
    expect(anchor).toMatchObject({ preservedSourceIssueId: source.id });
    expect(anchor.reportIssue.id).toBe(ownerAction.id);
    const result = await emitReport(base, ownerAction, anchor.preservedSourceIssueId);
    expect(result).toMatchObject({ emitted: true, card: { ensured: false, reason: "anchor-issue-terminal" } });
    expect(await humanCards(base)).toHaveLength(0);
  });
});
