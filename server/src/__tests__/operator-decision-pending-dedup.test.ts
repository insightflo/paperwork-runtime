import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog, agents, companies, createDb, issueComments, issues, issueWorkProducts,
  missionPlanArtifacts, missions, operatorDecisionContinuations, operatorDecisions,
  workflowDefinitions, workflowRuns, workflowStepRuns, workflowTransitionEvents,
} from "@paperwork/db";
import { operatorDecisionDefinitionSchema } from "@paperwork/shared/validators/operator-decision";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { sessionDb } from "./mission-superseded-plan-closeout.fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const review = {
  schemaVersion: "human-review-v1" as const,
  decisionSubject: "Choose the recovery continuation",
  evidence: [{ label: "Failed run", href: "/issues/failed", location: "Issue detail > evidence" }],
  interpretation: "The same failed mission is still waiting for a human decision.",
  impact: { ifApproved: "The selected continuation runs.", ifRejected: "The continuation remains stopped.", ifWrong: "The wrong continuation could run." },
  unresolvedFacts: [], questions: ["Is the selected continuation correct?"],
  recommendedNextStep: "Inspect the failure and decide.", requiredReviewer: "Human Operator",
};
const option = (id: string, recommended = false) => ({
  id, label: id, description: null, facts: [], evidenceRefs: [], ...(recommended ? { recommended } : {}),
});
const definition = (optionIds = ["one"], restartRecommended = false) => ({
  options: optionIds.map((id) => option(id, restartRecommended && id.includes("restart"))),
  actions: [
    { id: "choose", label: "Choose", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true },
    { id: "hold", label: "Hold", outcome: "hold" as const, tone: "neutral" as const, requiresSelection: false },
  ],
  selection: { min: 1, max: 1 },
  comment: { mode: "optional" as const, label: "Note", placeholder: null, maxLength: 100 },
  approvedScope: ["internal"], forbiddenScope: ["external"], humanReview: review,
});

describeDb("operator decision P0-41 pending dedup and card guards", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string, agentId: string, missionId: string, workflowDefinitionId: string, workflowRunId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("operator-decision-p041-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  beforeEach(async () => {
    await db.delete(activityLog);
    await db.delete(operatorDecisionContinuations);
    await db.delete(operatorDecisions);
    await db.delete(issueComments);
    await db.delete(workflowTransitionEvents);
    await db.delete(issueWorkProducts);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missionPlanArtifacts);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
    companyId = randomUUID(); agentId = randomUUID(); missionId = randomUUID();
    workflowDefinitionId = randomUUID(); workflowRunId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "P041Co", issuePrefix: `P${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: workflowDefinitionId, companyId, name: "wf" });
    await db.insert(workflowRuns).values({ id: workflowRunId, workflowId: workflowDefinitionId, companyId, missionId, triggeredBy: "test", status: "failed" });
  });

  async function oversightIssue(title = "Oversight anchor") {
    const id = randomUUID();
    await db.insert(issues).values({ id, companyId, missionId, title, status: "in_progress", assigneeAgentId: agentId });
    return id;
  }
  async function extraRun(status = "failed") {
    const id = randomUUID();
    await db.insert(workflowRuns).values({ id, workflowId: workflowDefinitionId, companyId, missionId, triggeredBy: "test", status });
    return id;
  }
  function cardInput(requestKey: string, issueId: string | null, extras: {
    rootCause?: string; failureKey?: string; stepRunId?: string; runId?: string; sourceId?: string;
    artifactRefs?: { label: string; uri: string }[]; definition?: ReturnType<typeof definition>;
  } = {}) {
    const runId = extras.runId ?? workflowRunId;
    return {
      schemaVersion: 1 as const, requestKey, priority: "high" as const, interactionType: "single_select" as const,
      title: "Recover failed run", description: "Choose one bounded continuation",
      sourceType: "mission_owner_human_input", sourceId: extras.sourceId ?? randomUUID(),
      sourceContext: {
        missionId, workflowId: workflowDefinitionId, workflowRunId: runId,
        ...(extras.rootCause ? { rootCause: extras.rootCause } : {}),
        ...(extras.failureKey ? { failureKey: extras.failureKey } : {}),
        artifactRefs: extras.artifactRefs ?? [],
        targetSnapshot: {
          ...(issueId ? { issueId, issueStatus: "in_progress" } : {}),
          ...(runId ? { workflowRunId: runId, workflowRunStatus: "failed" } : {}),
          ...(extras.stepRunId ? { stepRunId: extras.stepRunId, stepRunStatus: "failed" } : {}),
        },
      },
      definition: extras.definition ?? definition(), issueId,
      continuationMode: issueId ? "issue_current_assignee" as const : "none" as const,
    };
  }
  const create = (input: ReturnType<typeof cardInput>, actor = { type: "user" as const, id: "board" }) =>
    operatorDecisionWriteService(db).create(companyId, input, actor);
  const rowsForCompany = () => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));

  async function waitForMissionRowWaiter(applicationName: string) {
    const deadline = Date.now() + 5_000;
    let rows: Array<Record<string, unknown>> = [];
    while (Date.now() < deadline) {
      rows = await db.$client.unsafe<Array<Record<string, unknown>>>(
        "select pid, wait_event_type, wait_event, query from pg_stat_activity where application_name = $1",
        [applicationName],
      );
      if (rows.some((row) => row.wait_event_type === "Lock" && ["transactionid", "tuple"].includes(String(row.wait_event))
        && String(row.query).toLowerCase().includes('from "missions"') && String(row.query).toLowerCase().includes("for update"))) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`timed out waiting for mission row lock waiter: ${JSON.stringify(rows)}`);
  }

  async function expectTerminalCloseoutRace(sourceType: string) {
    const input = cardInput(`p041-race-${sourceType}-${randomUUID()}`, await oversightIssue());
    input.sourceType = sourceType;
    const applicationName = `p041-create-${sourceType}`;
    const raceDb = sessionDb(tempDb.connectionString, applicationName);
    const closeoutSql = await db.$client.reserve();
    let releaseCloseout = () => {};
    let closeoutOpen = false;
    try {
      await closeoutSql.unsafe("begin");
      closeoutOpen = true;
      await closeoutSql.unsafe("select id from missions where id = $1 for update", [missionId]);
      const closeout = (async () => {
        await closeoutSql.unsafe("update missions set status = 'completed', updated_at = now() where id = $1", [missionId]);
        await new Promise<void>((resolve) => { releaseCloseout = () => resolve(); });
        await closeoutSql.unsafe("commit");
        closeoutOpen = false;
      })().catch((error) => error);
      const write = operatorDecisionWriteService(raceDb).create(companyId, input, { type: "user", id: "board" })
        .then(() => "created", (error) => error);
      await waitForMissionRowWaiter(applicationName);
      releaseCloseout();
      const closeoutResult = await closeout;
      if (closeoutResult instanceof Error) throw closeoutResult;
      expect(await write).toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
      expect(await rowsForCompany()).toHaveLength(0);
    } finally {
      releaseCloseout();
      if (closeoutOpen) await closeoutSql.unsafe("rollback").catch(() => {});
      closeoutSql.release();
      await raceDb.$client.end({ timeout: 5 });
    }
  }

  it("deduplicates the same explicit root cause across changing issue, run, step, and request key", async () => {
    const secondRun = await extraRun();
    const first = await create(cardInput("p041same1", await oversightIssue(), { rootCause: "provider_capacity" }));
    const repeat = await create(cardInput("p041same2", await oversightIssue(), {
      rootCause: "provider_capacity", runId: secondRun, stepRunId: randomUUID(),
    }));
    expect(first.replayed).toBe(false);
    expect(repeat).toMatchObject({ replayed: true, deduplicated: true, decision: { id: first.decision.id } });
    expect(await rowsForCompany()).toHaveLength(1);
  });

  it("deduplicates real terminal oversight payload error codes across changed runs and request keys", async () => {
    const runTwo = await extraRun();
    const eventOne = randomUUID(), eventTwo = randomUUID();
    for (const [eventId, runId] of [[eventOne, workflowRunId], [eventTwo, runTwo]] as const) {
      await db.insert(workflowTransitionEvents).values({
        id: eventId, companyId, missionId, workflowRunId: runId, eventType: "terminal_mission_human_operator_report",
        layer: "workflow_validation", decision: "escalate", reason: "terminal_mission_no_continuation",
        reasonCode: "terminal_mission_human_operator_report",
        payload: { workflowRunId: runId, status: "reported", failedRuns: [{ id: runId, status: "failed", errorCode: "cms_publish_403" }] },
      });
    }
    const first = await create(cardInput("p041event1", await oversightIssue(), { sourceId: eventOne }));
    const repeat = await create(cardInput("p041event2", await oversightIssue(), { sourceId: eventTwo, runId: runTwo }));
    expect(repeat).toMatchObject({ replayed: true, deduplicated: true, decision: { id: first.decision.id } });
    expect(await rowsForCompany()).toHaveLength(1);
  });

  it("admits a distinct root cause or failure key on the same mission", async () => {
    await create(cardInput("p041cause-a", await oversightIssue(), { rootCause: "provider_capacity" }));
    const distinctCause = await create(cardInput("p041cause-b", await oversightIssue(), { rootCause: "internal_bug" }));
    const distinctKey = await create(cardInput("p041key-b", await oversightIssue(), { failureKey: "publish_401" }));
    expect(distinctCause.replayed).toBe(false);
    expect(distinctKey.replayed).toBe(false);
    expect(await rowsForCompany()).toHaveLength(3);
  });

  it("allows a fresh card after cancellation and again after resolution", async () => {
    const service = operatorDecisionWriteService(db);
    const first = await create(cardInput("p041terminal1", await oversightIssue()));
    await service.cancel(first.decision.id, { type: "user", id: "board" }, "test cancellation");
    const afterCancel = await create(cardInput("p041terminal2", await oversightIssue()));
    expect(afterCancel.replayed).toBe(false);
    await service.resolve(afterCancel.decision.id, { actionId: "choose", selectedOptionIds: ["one"], comment: null }, "board");
    const afterResolve = await create(cardInput("p041terminal3", await oversightIssue()));
    expect(afterResolve.replayed).toBe(false);
    const rows = await rowsForCompany();
    expect(rows.map((row) => row.status).sort()).toEqual(["cancelled", "pending", "resolved"]);
  });

  it.each(["completed", "cancelled"] as const)("rejects direct card creation when the mission is %s", async (status) => {
    await db.update(missions).set({ status }).where(eq(missions.id, missionId));
    await expect(create(cardInput(`p041-${status}`, await oversightIssue())))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(await rowsForCompany()).toHaveLength(0);
  });

  it.each(["mission_owner_human_input", "workflow_validation"])("rejects a %s card that waits behind terminal closeout", async (sourceType) => {
    await expectTerminalCloseoutRace(sourceType);
  });

  it("rejects terminal missions resolved through workflowRunId or issueId", async () => {
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, missionId));
    const runOnly = cardInput("p041-terminal-run", null);
    runOnly.sourceContext.missionId = null;
    await expect(create(runOnly)).rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    const issueOnly = cardInput("p041-terminal-issue", await oversightIssue());
    issueOnly.sourceContext.missionId = null;
    issueOnly.sourceContext.workflowRunId = null;
    issueOnly.sourceContext.targetSnapshot = { issueId: issueOnly.issueId!, issueStatus: "in_progress" };
    await expect(create(issueOnly)).rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(await rowsForCompany()).toHaveLength(0);
  });

  it("rejects even an exact replay or owner-lifetime-shaped create after mission closeout", async () => {
    const input = cardInput("p041-exact-replay", await oversightIssue());
    await create(input);
    await db.update(missions).set({ status: "completed" }).where(eq(missions.id, missionId));
    await expect(create(input)).rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    const ownerLifetime = { ...cardInput(`moi2:${randomUUID()}`, await oversightIssue()), requestKey: `moi2:${randomUUID()}` };
    await expect(create(ownerLifetime, { type: "agent", id: agentId }))
      .rejects.toMatchObject({ status: 409, message: "mission_terminal_operator_decision_rejected" });
    expect(await rowsForCompany()).toHaveLength(1);
  });

  it("omits restart but preserves replan when a registered content artifact exists anywhere in the mission", async () => {
    const artifactIssue = await oversightIssue("producer issue");
    await db.insert(issueWorkProducts).values({
      companyId, issueId: artifactIssue, type: "artifact", provider: "local_file", title: "content.json", status: "active",
    });
    const created = await create(cardInput("p041-artifact", await oversightIssue(), {
      definition: definition(["restart-workflow-from-start", "replan-mission", "retry-revised-input"], true),
    }));
    const ids = created.decision.definition.options.map((item) => item.id);
    expect(ids).toEqual(["replan-mission", "retry-revised-input"]);
    expect(created.decision.definition.options.some((item) => item.recommended)).toBe(false);
    expect(() => operatorDecisionDefinitionSchema.parse(created.decision.definition)).not.toThrow();
  });

  it("keeps restart and replan without an artifact, while artifactRefs strip only restart", async () => {
    const recoveryDefinition = definition(["restart-workflow-from-start", "replan-mission", "retry-revised-input"]);
    const noArtifact = await create(cardInput("p041-no-artifact", await oversightIssue(), { definition: recoveryDefinition }));
    expect(noArtifact.decision.definition.options.map((item) => item.id)).toEqual([
      "restart-workflow-from-start", "replan-mission", "retry-revised-input",
    ]);
    const withRef = await create(cardInput("p041-artifact-ref", await oversightIssue(), {
      definition: recoveryDefinition, artifactRefs: [{ label: "content.json", uri: "artifact:content.json" }],
      rootCause: "artifact_ref_case",
    }));
    expect(withRef.decision.definition.options.map((item) => item.id)).toEqual(["replan-mission", "retry-revised-input"]);
  });

  it("preserves restart-only options as a fail-safe instead of emitting a zero-option select card", async () => {
    const artifactIssue = await oversightIssue("producer issue");
    await db.insert(issueWorkProducts).values({
      companyId, issueId: artifactIssue, type: "artifact", provider: "local_file", title: "content.json", status: "active",
    });
    const restartOnly = definition(["restart-workflow-from-start"]);
    const created = await create(cardInput("p041-restart-only", await oversightIssue(), { definition: restartOnly }));
    expect(created.decision.definition.options.map((item) => item.id)).toEqual(["restart-workflow-from-start"]);
    expect(() => operatorDecisionDefinitionSchema.parse(created.decision.definition)).not.toThrow();
  });
});
