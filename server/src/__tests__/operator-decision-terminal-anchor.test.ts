/**
 * [purpose] B5(2026-11-16 실운영 확증): 종결(done/cancelled) 앵커 이슈에 묶인 mission_owner_human_input
 *   카드 처리 계약.
 *   - 스윕(sweepTerminalAnchorDeadCards): 공유 수명 규칙에 태운다 — 신선한 카드는 종결 앵커만으로
 *     취소하지 않고, 미션 종결/대체/TTL+완료 앵커만 취소한다. 비-moi·비-pending 카드는 쓰지 않는다.
 *   - resolve 가드: 종결 앵커 카드의 승인(approve)은 결정 기록만 남기고 승인 파생(revision run)을
 *     실행하지 않는다 — operator_decision.approved_revision_skipped 에 사유를 남긴다.
 *     활성 앵커 대조군은 파생이 실제 workflowRuns 행을 만든다(가드가 정당한 시작을 막지 않음).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issues,
  missionPlanArtifacts,
  missionPlanQaVerdicts,
  missions,
  operatorDecisionContinuations,
  operatorDecisions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { DEAD_CARD_SWEEP_ACTOR_ID, sweepTerminalAnchorDeadCards } from "../services/operator-decision-dead-card-sweep.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
if (!embeddedPostgresSupport.supported) {
  console.warn(`Skip dead-card sweep tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

const SAFETY_WINDOW_MS = 60_000;
const APPROVE_BODY = { actionId: "approve", selectedOptionIds: ["approve"], comment: null };
const PLAN_HASH = "b".repeat(64);

const approveDefinition = {
  options: [{ id: "approve", label: "Approve", description: null, facts: [], evidenceRefs: [] }],
  actions: [
    { id: "approve", label: "Approve", outcome: "approve" as const, tone: "primary" as const, requiresSelection: true },
    { id: "hold", label: "Hold", outcome: "hold" as const, tone: "neutral" as const, requiresSelection: false },
  ],
  selection: { min: 1, max: 1 },
  comment: { mode: "optional" as const, label: "Note", placeholder: null, maxLength: 100 },
  approvedScope: ["internal"],
  forbiddenScope: ["external"],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Choose the next operation",
    evidence: [{ label: "Linked work", href: "/issues/fixture", location: "Issue detail > evidence" }],
    interpretation: "The operator must choose one bounded continuation.",
    impact: { ifApproved: "The selected continuation runs.", ifRejected: "The continuation remains stopped.", ifWrong: "The wrong continuation could run." },
    unresolvedFacts: [], questions: ["Is the selected continuation correct?"],
    recommendedNextStep: "Open the linked work, verify the evidence, and decide.", requiredReviewer: "Human Operator",
  },
};

describeEmbeddedPostgres("terminal-anchor dead card handling", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let missionId: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("terminal-anchor-card-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  beforeEach(async () => {
    await db.delete(activityLog);
    await db.delete(operatorDecisionContinuations);
    await db.delete(operatorDecisions);
    await db.delete(issueComments);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(missionPlanQaVerdicts);
    await db.delete(missionPlanArtifacts);
    await db.delete(workflowDefinitions);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
    companyId = randomUUID();
    agentId = randomUUID();
    missionId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "AnchorCo", issuePrefix: `A${companyId.slice(0, 4)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Owner" });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: "Live mission", status: "active" });
  });

  async function seedAnchor(options: { status: string; terminalAge?: "old" | "fresh" }) {
    const issueId = randomUUID();
    const updatedAt = options.terminalAge === "fresh"
      ? new Date()
      : new Date(Date.now() - SAFETY_WINDOW_MS - 60_000);
    await db.insert(issues).values({
      id: issueId, companyId, missionId, title: "Owner action", status: options.status,
      assigneeAgentId: agentId, updatedAt,
    });
    return issueId;
  }

  async function insertCard(options: {
    issueId: string | null;
    status?: "pending" | "resolved" | "cancelled";
    sourceType?: string;
  }) {
    const cardId = randomUUID();
    const status = options.status ?? "pending";
    await db.insert(operatorDecisions).values({
      id: cardId, companyId, requestKey: randomUUID(), requestHash: "hash", status,
      interactionType: "single_select", title: "Human input", description: "",
      sourceType: options.sourceType ?? "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: { missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
      issueId: options.issueId,
      definition: approveDefinition,
      continuationMode: "issue_current_assignee",
      requestedByAgentId: agentId,
      ...(status === "resolved" ? {
        result: { actionId: "approve", outcome: "approve", selectedOptionIds: ["approve"], comment: null },
        resolvedByUserId: "board", resolvedAt: new Date(),
      } : {}),
      ...(status === "cancelled" ? { cancelledAt: new Date() } : {}),
    });
    return cardId;
  }

  const cardRow = (id: string) => db.select().from(operatorDecisions)
    .where(eq(operatorDecisions.id, id)).then((rows) => rows[0] ?? null);
  const cardActivities = (id: string) => db.select().from(activityLog).where(eq(activityLog.entityId, id));

  describe("lifetime-routed dead card sweep", () => {
    it.each(["done", "cancelled"] as const)("keeps a fresh moi card on a %s anchor because anchor age is not card TTL", async (terminalStatus) => {
      const anchorId = await seedAnchor({ status: terminalStatus });
      const cardId = await insertCard({ issueId: anchorId });
      const now = new Date();
      // [P0-12 prefilter] TTL이 지나지 않은 신선한 카드는 회수 후보가 아니라 스윕이 검사하지도
      //   않는다(checked 0) — 종결 앵커만으로는 어떤 수명 규칙도 발화하지 않으며, 생존 불변은 아래
      //   pending·무활동 단언이 보장한다.
      await expect(sweepTerminalAnchorDeadCards(db, now)).resolves.toEqual({ checked: 0, cancelled: 0 });
      expect(await cardRow(cardId)).toMatchObject({ status: "pending", cancelledAt: null });
      expect(await cardActivities(cardId)).toHaveLength(0);
    });

    it("expires once after card TTL plus a done anchor with dead-sweep audit, then the second sweep is a no-op", async () => {
      const anchorId = await seedAnchor({ status: "done" });
      const cardId = await insertCard({ issueId: anchorId });
      const future = new Date(Date.now() + 25 * 60 * 60 * 1000);
      await expect(sweepTerminalAnchorDeadCards(db, future)).resolves.toEqual({ checked: 1, cancelled: 1 });
      expect(await cardRow(cardId)).toMatchObject({ status: "cancelled", cancelledAt: future });
      const cancels = (await cardActivities(cardId)).filter((row) => row.action === "operator_decision.cancelled");
      expect(cancels).toHaveLength(1);
      expect(cancels[0]).toMatchObject({ actorType: "user", actorId: DEAD_CARD_SWEEP_ACTOR_ID });
      expect(cancels[0]?.details).toMatchObject({
        cancelledByActorType: "user", cancelledByActorId: DEAD_CARD_SWEEP_ACTOR_ID,
        reason: "ttl_expired", missionId,
      });
      await expect(sweepTerminalAnchorDeadCards(db, future)).resolves.toEqual({ checked: 0, cancelled: 0 });
      expect((await cardActivities(cardId)).filter((row) => row.action === "operator_decision.cancelled")).toHaveLength(1);
    });

    it("uses the shared mission-terminal rule even when the anchor is still active", async () => {
      const anchorId = await seedAnchor({ status: "in_progress" });
      const cardId = await insertCard({ issueId: anchorId });
      await db.update(missions).set({ status: "completed" }).where(eq(missions.id, missionId));
      await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 1, cancelled: 1 });
      expect(await cardRow(cardId)).toMatchObject({ status: "cancelled" });
      const [cancelActivity] = (await cardActivities(cardId)).filter((row) => row.action === "operator_decision.cancelled");
      expect(cancelActivity?.details).toMatchObject({ reason: "mission_terminal", missionId });
    });

    it("does not scan non-moi or already-resolved cards", async () => {
      const anchorId = await seedAnchor({ status: "done" });
      const nonMoiId = await insertCard({ issueId: anchorId, sourceType: "workflow_step" });
      const resolvedId = await insertCard({ issueId: anchorId, status: "resolved" });
      await expect(sweepTerminalAnchorDeadCards(db, new Date())).resolves.toEqual({ checked: 0, cancelled: 0 });
      expect(await cardRow(nonMoiId)).toMatchObject({ status: "pending", cancelledAt: null });
      expect(await cardRow(resolvedId)).toMatchObject({ status: "resolved" });
    });
  });

  describe("resolve terminal-anchor guard", () => {
    /** 승인=시작 계약의 board-wait 상태를 만든다(수정 미션 + 통과한 계획 검토 + paqo 정의). */
    async function seedRevisionWait() {
      const sourceMissionId = randomUUID();
      const revisionId = randomUUID();
      await db.insert(missions).values({ id: sourceMissionId, companyId, ownerAgentId: agentId, title: "Source", status: "completed" });
      await db.insert(missions).values({ id: revisionId, companyId, ownerAgentId: agentId, title: "Revision", status: "active", sourceMissionId });
      const [definition] = await db.insert(workflowDefinitions).values({
        companyId, missionId: revisionId, name: "Revision", sourceKind: "paqo",
        definitionHash: "a".repeat(64),
        stepsJson: [{ id: "write", name: "Write", type: "agent", agentId, dependencies: [] }],
      }).returning();
      const qaIssueId = randomUUID();
      await db.insert(issues).values({ id: qaIssueId, companyId, missionId: revisionId, title: "QA", status: "done" });
      await db.insert(missionPlanArtifacts).values({
        companyId, missionId: revisionId, revision: 1, ownerAgentId: agentId, missionGoal: "revise", status: "active",
        refs: {
          ownerPlanDecision: { decisionHash: PLAN_HASH },
          planQa: { issueId: qaIssueId, decisionHash: PLAN_HASH },
          paqoWorkflow: { workflowDefinitionId: definition.id, decisionHash: PLAN_HASH },
        },
      });
      await db.insert(missionPlanQaVerdicts).values({
        companyId, missionId: revisionId, planQaIssueId: qaIssueId, decisionHash: PLAN_HASH,
        verdict: "pass", reviewerUserId: "local-board",
      });
      return { revisionId };
    }

    async function createApprovalCard(anchorId: string, revisionId: string) {
      const service = operatorDecisionWriteService(db);
      return service.create(companyId, {
        schemaVersion: 1 as const,
        requestKey: `moi1:anchor-guard-${randomUUID()}`,
        priority: "high" as const,
        interactionType: "single_select" as const,
        title: "Revision approval",
        description: "Approve the revised plan",
        sourceType: "mission_owner_human_input",
        sourceId: randomUUID(),
        sourceContext: { missionId: revisionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
        definition: approveDefinition,
        issueId: anchorId,
        continuationMode: "issue_current_assignee" as const,
      }, { type: "agent", id: agentId });
    }

    const revisionRuns = (revisionId: string) => db.select().from(workflowRuns)
      .where(eq(workflowRuns.missionId, revisionId));

    it("records the approval on a terminal-anchor card but skips the derived revision start", async () => {
      const { revisionId } = await seedRevisionWait();
      const anchorId = await seedAnchor({ status: "done" });
      const created = await createApprovalCard(anchorId, revisionId);

      const resolved = await operatorDecisionWriteService(db).resolve(created.decision.id, APPROVE_BODY, "board");
      expect(resolved).toMatchObject({ applied: true, decision: { status: "resolved" } });

      // continuation 은 resolve 트랜잭션에서 이미 issue_terminal 로 막힌다(기존 계약 재확인).
      expect(await db.select().from(operatorDecisionContinuations)).toHaveLength(1);
      expect(await db.select().from(operatorDecisionContinuations).then((rows) => rows[0]))
        .toMatchObject({ state: "blocked", errorCode: "issue_terminal" });
      // 승인 파생(revision run)은 시작되지 않고 스킵 사유만 남는다.
      expect(await revisionRuns(revisionId)).toHaveLength(0);
      const activities = await cardActivities(created.decision.id);
      const [skipped] = activities.filter((row) => row.action === "operator_decision.approved_revision_skipped");
      expect(skipped?.details).toMatchObject({
        reason: "anchor-issue-terminal", issueId: anchorId, issueStatus: "done", missionId: revisionId,
      });
      expect(activities.filter((row) => row.action === "operator_decision.continuation_blocked")).toHaveLength(1);
      expect(activities.filter((row) => row.action === "operator_decision.resolved")).toHaveLength(1);
    });

    it("starts the derived revision run for the same approval on a live anchor (guard is not a blanket block)", async () => {
      const { revisionId } = await seedRevisionWait();
      const anchorId = await seedAnchor({ status: "in_progress" });
      const created = await createApprovalCard(anchorId, revisionId);

      const resolved = await operatorDecisionWriteService(db).resolve(created.decision.id, APPROVE_BODY, "board");
      expect(resolved).toMatchObject({ applied: true });

      // 파생은 커밋 후 비동기(void)로 시작된다 — 내구 행이 생길 때까지 짧게 기다린다.
      let runs = await revisionRuns(revisionId);
      for (let attempt = 0; attempt < 50 && runs.length === 0; attempt += 1) {
        await new Promise((sleep) => setTimeout(sleep, 100));
        runs = await revisionRuns(revisionId);
      }
      expect(runs).toHaveLength(1);
      const activities = await cardActivities(created.decision.id);
      expect(activities.filter((row) => row.action === "operator_decision.approved_revision_skipped")).toHaveLength(0);
    });
  });
});
