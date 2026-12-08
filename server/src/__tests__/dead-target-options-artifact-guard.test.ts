import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, issueWorkProducts, issues, missions, operatorDecisions, workflowDefinitions, workflowStepOutputBindings, workflowStepRuns, type Db } from "@paperwork/db";
import type { OperatorDecisionDefinition } from "@paperwork/shared/types/operator-decision";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowRun } from "./helpers/frozen-workflow-run.js";
import { guardCreateDecisionOptions, SERVER_EXECUTABLE_CARD_ACTIONS } from "../services/missions/human-card-options-contract.js";
import { buildContextualFallbackOptions } from "../services/missions/escalation-card-context.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";
import { createOwnerUnblockCapEscalationCard, ensureOwnerUnblockCapEscalation } from "../services/missions/owner-unblock-cap-escalation.js";
import { MAX_SOURCE_ANCHORS } from "../services/missions/unblock-source-eligibility.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID, WORKFLOW_RESTART_FROM_START_SCOPE } from "../services/missions/workflow-restart-option.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

function definitionWithOptions(ids: string[]): OperatorDecisionDefinition {
  return {
    options: ids.map((id) => ({ id, label: id, description: null, facts: [], evidenceRefs: [] })),
    actions: [{ id: "submit", label: "제출", outcome: "submit", tone: "primary", requiresSelection: true }],
    selection: { min: 1, max: 1 },
    comment: { mode: "optional", label: null, placeholder: null, maxLength: 500 },
    approvedScope: ["operator_decision.resolve", WORKFLOW_RESTART_FROM_START_SCOPE],
    forbiddenScope: [],
  };
}

describe("dead-target artifact guard option contract (unit)", () => {
  it("strips restart while preserving replan, reassign, and cancel when artifacts exist", () => {
    const guarded = guardCreateDecisionOptions(definitionWithOptions([
      WORKFLOW_RESTART_FROM_START_OPTION_ID, "replan-mission", "reassign-owner", "cancel-mission",
    ]), { artifactExists: true, nonRestartableFailure: null });
    expect(guarded.options.map((option) => option.id)).toEqual(["replan-mission", "reassign-owner", "cancel-mission"]);
    expect(guarded.approvedScope).not.toContain(WORKFLOW_RESTART_FROM_START_SCOPE);
    expect(SERVER_EXECUTABLE_CARD_ACTIONS.replan_mission.allowWhenArtifactExists).toBe(true);
    expect(SERVER_EXECUTABLE_CARD_ACTIONS.restart_from_start.allowWhenArtifactExists).toBe(false);
  });

  it("still strips restart for non-restartable failures without touching replan", () => {
    const guarded = guardCreateDecisionOptions(definitionWithOptions([
      WORKFLOW_RESTART_FROM_START_OPTION_ID, "replan-mission", "cancel-mission",
    ]), { artifactExists: false, nonRestartableFailure: "dead_target_404" });
    expect(guarded.options.map((option) => option.id)).toEqual(["replan-mission", "cancel-mission"]);
  });

  it.each([true, false] as const)("includes replan-mission in unique contextual fallback options when hasFailedRun is %s", (hasFailedRun) => {
    const result = buildContextualFallbackOptions({
      failureContext: "fetch-tool HTTP 503 service unavailable after 3 retries",
      hasFailedRun,
    });
    expect(result).not.toBeNull();
    const ids = result!.structuredOptions.map((option) => option.id);
    expect(ids).toContain("replan-mission");
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeLessThanOrEqual(12);
  });
});

describeDb("dead-target artifact guard live embedded-postgres contract", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("card-1d3-artifact-guard-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    const ownerAgentId = randomUUID();
    const missionId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name, issuePrefix: randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase(),
    });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
    const [mission] = await db.insert(missions).values({
      id: missionId, companyId, ownerAgentId, title: `${name} mission`, status: "active",
    }).returning();
    return { companyId, ownerAgentId, missionId, mission: mission! };
  }

  async function seedArtifactBearingDeadTarget(kind: "issueWorkProduct" | "stepOutputBinding") {
    const base = await seedCompany(`CARD-1d3 ${kind}`);
    const workflowId = randomUUID();
    const workflowRunId = randomUUID();
    await db.insert(workflowDefinitions).values({
      id: workflowId, companyId: base.companyId, name: "Artifact bearing workflow", stepsJson: [],
    });
    await insertFrozenWorkflowRun(db, {
      id: workflowRunId, workflowId, companyId: base.companyId, missionId: base.missionId,
      status: "failed", completedAt: new Date(),
    });
    const [oversight] = await db.insert(issues).values({
      companyId: base.companyId, missionId: base.missionId, title: "[OVERSIGHT] artifact-bearing mission",
      status: "in_progress", originKind: "mission_main_executor_oversight", assigneeAgentId: base.ownerAgentId,
    }).returning();
    const [step] = await db.insert(workflowStepRuns).values({
      workflowRunId, stepId: "collect", status: "failed", issueId: null,
    }).returning({ id: workflowStepRuns.id });

    if (kind === "issueWorkProduct") {
      await db.insert(issueWorkProducts).values({
        companyId: base.companyId, issueId: oversight!.id, type: "artifact", provider: "local_file",
        title: "prior-step-output.json", status: "active",
      });
    } else {
      const [product] = await db.insert(issueWorkProducts).values({
        companyId: base.companyId, issueId: oversight!.id, type: "file", provider: "local_file",
        title: "binding-only-output.json", status: "active",
      }).returning({ id: issueWorkProducts.id });
      await db.insert(workflowStepOutputBindings).values({
        companyId: base.companyId, workflowRunId, consumerStepRunId: step!.id,
        referencedStepId: "collect", workProductId: product!.id,
      });
    }
    return { ...base, oversight: oversight!, workflowRunId };
  }

  it.each(["issueWorkProduct", "stepOutputBinding"] as const)(
    "keeps replan-mission and drops restart-workflow-from-start on a mission bearing %s",
    async (kind) => {
      const w = await seedArtifactBearingDeadTarget(kind);
      const result = await ensureDeadTargetHumanEscalation(db, {
        companyId: w.companyId, missionId: w.missionId, ownerAgentId: w.ownerAgentId,
        loopKey: "tool_recovery_target_missing",
        anchors: [{ id: w.oversight.id, status: w.oversight.status, title: w.oversight.title, identifier: w.oversight.identifier }],
        ownerActionIssueId: w.oversight.id, sourceIssueId: null, reason: "dead target", evidence: "source_terminal",
      });
      expect(result).toEqual({ ensured: true, reason: "card-created" });
      const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
      expect(card).toBeTruthy();
      expect(card!.definition.options.map((option) => option.id)).toEqual(["replan-mission", "reassign-owner", "cancel-mission"]);
      expect(card!.definition.options.some((option) => option.id === WORKFLOW_RESTART_FROM_START_OPTION_ID)).toBe(false);
      expect(card!.definition.approvedScope).not.toContain(WORKFLOW_RESTART_FROM_START_SCOPE);
    },
  );

  it("creates the owner unblock cap card with Korean symptom and recommended next step", async () => {
    const base = await seedCompany("CARD-1d3 cap copy");
    const [source] = await db.insert(issues).values({
      companyId: base.companyId, missionId: base.missionId, title: "막힌 원천",
      identifier: `CAP-S-${randomUUID().slice(0, 8)}`, status: "blocked",
    }).returning();
    await db.insert(issues).values({
      companyId: base.companyId, missionId: base.missionId, title: "미션 감독", status: "todo",
      assigneeAgentId: base.ownerAgentId, originKind: "mission_main_executor_oversight",
    });
    const [latestAnchor] = await db.insert(issues).values({
      companyId: base.companyId, missionId: base.missionId, title: "종결된 언블록 앵커", status: "done",
      assigneeAgentId: base.ownerAgentId, originKind: "mission_main_executor_unblock", originId: source!.id,
    }).returning();
    const escalation = await ensureOwnerUnblockCapEscalation(db, {
      mission: base.mission, source: source!, latestAnchor: latestAnchor!,
      visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null,
    });
    expect(escalation).toBeTruthy();
    await createOwnerUnblockCapEscalationCard(db, { mission: base.mission, source: source!, escalation: escalation! });

    const [card] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, base.companyId));
    const humanReview = card?.definition.humanReview;
    expect(humanReview?.symptom).toMatch(/[가-힣]/);
    expect(humanReview?.symptom).toContain("언블록 앵커");
    expect(humanReview?.recommendedNextStep).toMatch(/[가-힣]/);
    expect(humanReview?.recommendedNextStep).toContain("재계획");
    expect(`${humanReview?.symptom ?? ""}\n${humanReview?.recommendedNextStep ?? ""}`).not.toMatch(
      /remains blocked|Automatic owner-anchor|Human operator must choose|recovery path/i,
    );
  });
});
