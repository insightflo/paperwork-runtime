import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues, missions, workflowDefinitions, workflowRuns, type Db } from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { insertFrozenWorkflowDefinitionAndRun } from "./helpers/frozen-workflow-run.js";
import {
  buildContextualFallbackOptions,
  contextualizeEscalationFailure,
} from "../services/missions/escalation-card-context.js";
import { resolveDeadTargetCardContext } from "../services/missions/dead-target-card-context.js";
import { buildMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { WORKFLOW_RESTART_FROM_START_OPTION_ID } from "../services/missions/workflow-restart-option.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip CARD-1b context contract: ${support.reason ?? "unsupported"}`);

const ACTIVE_GRACE_NOTICE = "대상 실행이 아직 진행 중(또는 유예 대기) 상태이며 장시간 진전이 없어, 아래 복구 방향 중 하나를 선택해 주세요.";
const QA_TOKEN = "qa_artifact_input_contract_required";

function expectNoRestart(ids: readonly string[]) {
  expect(ids).not.toContain(WORKFLOW_RESTART_FROM_START_OPTION_ID);
}

describe("CARD-1b escalation context classification", () => {
  it.each(["per_call_time_fuse_exceeded", "turn_budget_exceeded"])(
    "classifies %s as an execution-budget failure with bounded recovery recommendations",
    (token) => {
      const reason = `owner executor failed with ${token}`;
      const ctx = contextualizeEscalationFailure({ reason });
      expect(ctx?.failureKind).toBe("execution_budget_exceeded");
      expect(ctx?.preferredOptionIds).toEqual(["resume-this-run", "retry-revised-input", "replan-mission"]);
      expect(ctx?.preferredOptionIds).not.toContain(WORKFLOW_RESTART_FROM_START_OPTION_ID);

      const withFailedRun = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun: true });
      expect(withFailedRun?.recommendedOptionId).toBe("resume-this-run");
      expect(withFailedRun?.structuredOptions.find((option) => option.id === "resume-this-run")).toMatchObject({
        recommended: true,
        recommendationReason: ctx?.recommendationReason,
      });
      expectNoRestart(withFailedRun?.structuredOptions.map((option) => option.id) ?? []);

      const withoutFailedRun = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun: false });
      expect(withoutFailedRun?.recommendedOptionId).toBe("retry-revised-input");
      expect(withoutFailedRun?.structuredOptions.find((option) => option.id === "retry-revised-input")).toMatchObject({
        recommended: true,
        recommendationReason: ctx?.recommendationReason,
      });
      expectNoRestart(withoutFailedRun?.structuredOptions.map((option) => option.id) ?? []);
    },
  );

  it("classifies the QA artifact input contract signal and recommends replan-mission with or without a failed run", () => {
    const reason = `qa gate aborted: ${QA_TOKEN}`;
    const ctx = contextualizeEscalationFailure({ reason });
    expect(ctx?.failureKind).toBe("qa_artifact_contract_missing");
    expect(ctx?.preferredOptionIds).toEqual(["replan-mission", "retry-revised-input"]);

    for (const hasFailedRun of [false, true]) {
      const options = buildContextualFallbackOptions({ failureContext: reason, hasFailedRun });
      expect(options?.recommendedOptionId).toBe("replan-mission");
      expect(options?.recommendationReason).toBe(ctx?.recommendationReason);
      const replan = options?.structuredOptions.find((option) => option.id === "replan-mission");
      expect(replan).toMatchObject({ recommended: true, recommendationReason: ctx?.recommendationReason });
      expect(options?.structuredOptions.filter((option) => option.recommended === true)).toHaveLength(1);
      expectNoRestart(options?.structuredOptions.map((option) => option.id) ?? []);
    }
  });

  it("keeps legacy upstream 5xx priority for mixed text and preserves negative regex boundaries", () => {
    const mixed = contextualizeEscalationFailure({
      reason: "generate-image failed: 502 Bad Gateway after retry; per_call_time_fuse_exceeded",
    });
    expect(mixed?.failureKind).toBe("upstream_5xx");
    expect(mixed?.preferredOptionIds[0]).toBe("resume-this-run");
    expect(contextualizeEscalationFailure({ reason: '{"targetStatus":503}' })).toBeNull();
    expect(contextualizeEscalationFailure({ reason: "ordinary tool failure" })).toBeNull();
  });

  it("keeps the new Korean copy within 64/220/280/900 schema ceilings", () => {
    for (const reason of ["per_call_time_fuse_exceeded", "turn_budget_exceeded", QA_TOKEN]) {
      const ctx = contextualizeEscalationFailure({ reason });
      expect(ctx).not.toBeNull();
      expect(ctx?.titleSuffix.length).toBeLessThanOrEqual(64);
      expect(ctx?.symptomKo.length).toBeLessThanOrEqual(220);
      expect(ctx?.nextActionKo.length).toBeLessThanOrEqual(280);
      expect(ctx?.recommendationReason.length).toBeLessThanOrEqual(900);
    }
  });
});

async function seedWorld(db: Db, status: string) {
  const companyId = randomUUID();
  const ownerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: "CARD-1b Co",
    status: "active",
    issuePrefix: `C${randomUUID().replaceAll("-", "").slice(0, 7).toUpperCase()}`,
  });
  await db.insert(agents).values({
    id: ownerAgentId,
    companyId,
    name: "Mission Owner",
    role: "operator",
    status: "active",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: {},
    permissions: {},
  });
  await db.insert(missions).values({ id: missionId, companyId, ownerAgentId, title: "CARD-1b mission", status: "active" });
  const { run } = await insertFrozenWorkflowDefinitionAndRun(db, {
    companyId,
    missionId,
    status,
    startedAt: new Date(),
  });
  const [ownerAction] = await db.insert(issues).values({
    companyId,
    missionId,
    assigneeAgentId: ownerAgentId,
    title: "CARD-1b oversight",
    status: "blocked",
  }).returning();
  if (!ownerAction) throw new Error("owner action fixture insert failed");
  return { companyId, ownerAgentId, missionId, workflowRunId: run.id, ownerActionIssueId: ownerAction.id };
}

function deadTargetInput(world: Awaited<ReturnType<typeof seedWorld>>, extra: {
  loopKey?: string;
  reason?: string;
  evidence?: string;
} = {}) {
  return {
    companyId: world.companyId,
    missionId: world.missionId,
    loopKey: extra.loopKey ?? "stale_native_run",
    ownerActionIssueId: world.ownerActionIssueId,
    anchorId: world.ownerActionIssueId,
    sourceIssueId: null,
    workflowRunId: world.workflowRunId,
    reason: extra.reason ?? "dead target",
    evidence: extra.evidence ?? "source_terminal",
  };
}

function ownerCardFor(world: Awaited<ReturnType<typeof seedWorld>>, context: Awaited<ReturnType<typeof resolveDeadTargetCardContext>>) {
  return buildMissionOwnerHumanInputDecisionCard({
    companyId: world.companyId,
    missionId: world.missionId,
    decisionEventId: randomUUID(),
    decision: "escalate",
    ownerActionIssueId: world.ownerActionIssueId,
    ownerActionIssueStatus: "blocked",
    requestedByAgentId: world.ownerAgentId,
    actorType: "system",
    reason: context.cardReason,
    nextAction: context.cardNextAction,
    evidence: context.cardEvidence,
    workflowRunId: context.workflowRunId,
    structuredOptions: context.structuredOptions,
    recommendedOptionId: context.recommendedOptionId,
    recommendationReason: context.recommendationReason,
    prerequisiteNotice: context.prerequisiteNotice,
  });
}

describeEP("CARD-1b dead-target running grace context", () => {
  let db: Db;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("card1b-context-");
    db = createDb(temp.connectionString);
  }, 180_000);

  afterEach(async () => {
    await db.delete(issues);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await temp?.cleanup();
  });

  it.each(["stale_native_run", "retry_source_issue"])(
    "removes terminated-source wording for a running native run under %s",
    async (loopKey) => {
      const world = await seedWorld(db, "running");
      const context = await resolveDeadTargetCardContext(db, deadTargetInput(world, { loopKey }));
      expect(context.workflowRunId).toBe(world.workflowRunId);
      expect(context.prerequisiteNotice).toBe(ACTIVE_GRACE_NOTICE);
      const ownerCard = ownerCardFor(world, context);
      const surfaced = [
        context.prerequisiteNotice,
        context.cardReason,
        context.cardNextAction,
        ownerCard.definition.humanReview?.unresolvedFacts.join("\n"),
      ].filter(Boolean).join("\n");
      expect(surfaced).not.toContain("종결된 원천");
      expect(surfaced).not.toContain("종결되거나");
      expect(context.cardReason).toContain("아직 진행 중(또는 유예 대기)");
    },
  );

  it("preserves missing-tool-target breaker copy on a running workflow run", async () => {
    const world = await seedWorld(db, "running");
    const input = deadTargetInput(world, {
      loopKey: "tool_recovery_target_missing",
      reason: "Tool recovery repeated no_op(target_missing) 3 times.",
    });
    const plain = await resolveDeadTargetCardContext(db, { ...input, evidence: "source_terminal" });
    const contextual = await resolveDeadTargetCardContext(db, { ...input, evidence: "source_terminal qa failed" });
    for (const context of [plain, contextual]) {
      expect(context.cardReason).toContain("도구 단계 복구 대상이 지정되지 않아 무한 대기 루프를 중단하고 사람 결정을 요청했습니다");
      expect(context.cardReason).not.toContain("아직 진행 중(또는 유예 대기)");
    }
    expect(plain.prerequisiteNotice).toBe("종결된 원천은 재실행할 수 없어 아래 복구 방법 중 하나를 선택해야 합니다.");
  });

  it("combines stale running state with the QA contract signal and recommends replan-mission in Korean", async () => {
    const world = await seedWorld(db, "running");
    const context = await resolveDeadTargetCardContext(db, deadTargetInput(world, {
      evidence: `run=${world.workflowRunId} ${QA_TOKEN}`,
    }));
    expect(context.recommendedOptionId).toBe("replan-mission");
    const replan = context.structuredOptions.find((option) => option.id === "replan-mission");
    expect(replan).toMatchObject({ recommended: true, recommendationReason: context.recommendationReason });
    expect(context.cardReason).toContain("QA 단계의 산출물 입력 계약");
    expect(context.cardNextAction).toContain("재계획(replan)");
    const ownerCard = ownerCardFor(world, context);
    const surfaced = [
      context.prerequisiteNotice,
      context.cardReason,
      context.cardNextAction,
      ownerCard.definition.humanReview?.unresolvedFacts.join("\n"),
    ].filter(Boolean).join("\n");
    expect(surfaced).not.toContain("종결된 원천");
    expect(surfaced).not.toContain("종결되거나");
    const preservedReason = "한국어 원문 사유가 이미 있습니다.";
    const preserved = await resolveDeadTargetCardContext(db, deadTargetInput(world, { reason: preservedReason, evidence: QA_TOKEN }));
    expect(preserved.cardReason).toBe(preservedReason);
  });
});
