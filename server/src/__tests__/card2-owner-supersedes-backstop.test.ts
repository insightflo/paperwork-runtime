import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { MissionOwnerDecisionSubmit } from "@paperwork/shared";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  operatorDecisions,
  workflowTransitionEvents,
  type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { insertFrozenMissionRecoveryEvidence } from "./helpers/frozen-workflow-run.js";
import { workflowAgentApiRoutes } from "../routes/workflow-agent-api.js";
import { errorHandler } from "../middleware/index.js";
import { createMissionOwnerHumanInputDecisionCard } from "../services/missions/mission-owner-human-input-card.js";
import { SUPERSEDE_SYSTEM_BACKSTOP_REASON } from "../services/missions/system-backstop-card-supersede.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const OWNER_OPTIONS = [
  { id: "cancel-mission", action: "cancel_mission", label: "미션 취소", outcomeSummary: "미션을 종결합니다." },
  { id: "replan-mission", action: "replan_mission", label: "재계획", outcomeSummary: "대체 경로로 재계획합니다." },
];
const CONCRETE_REASON = "입력 주소가 없는 페이지(404)로 확인되어 사람의 방향 결정이 필요합니다.";

type World = {
  companyId: string; missionId: string; agentId: string; issueId: string; sourceIssueId: string;
  unblockIssueId: string; workflowRunId: string; runId: string; evidence: string;
};

describeDb("CARD-2 G2 owner decision supersedes mechanical backstop cards", () => {
  let pg: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    pg = await startEmbeddedPostgresTestDatabase("paperwork-card2-g2-");
    db = createDb(pg.connectionString);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await pg?.cleanup();
  });

  async function seedWorld(): Promise<World> {
    const w = {
      companyId: randomUUID(), missionId: randomUUID(), agentId: randomUUID(),
      issueId: randomUUID(), sourceIssueId: randomUUID(), unblockIssueId: randomUUID(),
      workflowRunId: "", runId: randomUUID(), evidence: "",
    };
    await db.insert(companies).values({ id: w.companyId, name: "CARD2 G2", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(agents).values({ id: w.agentId, companyId: w.companyId, name: "Owner", status: "active" });
    await db.insert(missions).values({ id: w.missionId, companyId: w.companyId, ownerAgentId: w.agentId, title: "CARD2 G2", status: "active" });
    await db.insert(issues).values([
      { id: w.sourceIssueId, companyId: w.companyId, missionId: w.missionId, title: "source work", status: "blocked" },
      { id: w.issueId, companyId: w.companyId, missionId: w.missionId, title: "[OVERSIGHT] card2", status: "in_progress",
        originKind: "mission_main_executor_oversight", assigneeAgentId: w.agentId },
      { id: w.unblockIssueId, companyId: w.companyId, missionId: w.missionId, title: "[UNBLOCK] card2", status: "in_progress",
        originKind: "mission_main_executor_unblock", originId: w.sourceIssueId, assigneeAgentId: w.agentId },
    ]);
    await db.insert(heartbeatRuns).values({
      id: w.runId, companyId: w.companyId, agentId: w.agentId, issueId: w.issueId, status: "running",
    });
    await db.update(issues).set({ checkoutRunId: w.runId }).where(eq(issues.id, w.issueId));
    const recovery = await insertFrozenMissionRecoveryEvidence(db, { companyId: w.companyId, missionId: w.missionId });
    w.evidence = recovery.evidence;
    w.workflowRunId = recovery.run.id;
    return w;
  }

  function app(w: World) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = { type: "agent", agentId: w.agentId, companyId: w.companyId, runId: w.runId };
      next();
    });
    server.use("/api", workflowAgentApiRoutes(db));
    server.use(errorHandler);
    return server;
  }

  const post = (w: World, data: MissionOwnerDecisionSubmit) => request(app(w))
    .post(`/api/issues/${w.issueId}/owner-recovery/decision`)
    .send({ ...data, evidence: w.evidence });
  const keyed = (requestKey: string): MissionOwnerDecisionSubmit => ({
    decision: "request_input",
    reason: CONCRETE_REASON,
    structuredOptions: OWNER_OPTIONS,
    humanRequest: { schemaVersion: 1, requestKey, expectedCurrentLifetimeId: null },
  });

  async function seedMechanicalCard(w: World, eventType: string, key: string, anchorIssueId = w.unblockIssueId) {
    const decisionEventId = randomUUID();
    const terminal = eventType === "terminal_mission_human_operator_report";
    const unblockCap = eventType === "mission_owner_unblock_cap_escalation";
    const cardIssueId = unblockCap ? w.issueId : anchorIssueId;
    const payload = terminal
      ? { ownerActionIssueId: anchorIssueId, workflowRunId: w.workflowRunId, status: "reported",
        failedRuns: [{ id: w.workflowRunId, status: "failed", errorCode: null }] }
      : unblockCap
        ? { kind: eventType, ownerActionIssueId: w.unblockIssueId, anchorIssueId: w.issueId,
          sourceIssueId: w.sourceIssueId, workflowRunId: w.workflowRunId, visibleAnchors: 3, cap: 3 }
        : { kind: eventType, ownerActionIssueId: anchorIssueId, anchorIssueId, sourceIssueId: w.sourceIssueId, loopKey: key };
    await db.insert(workflowTransitionEvents).values({
      id: decisionEventId, companyId: w.companyId, missionId: w.missionId,
      workflowRunId: w.workflowRunId, issueId: anchorIssueId, eventType,
      layer: terminal ? "workflow_validation" : "mission_owner_recovery",
      toStatus: terminal ? "blocked" : "escalated", decision: "escalate",
      reason: terminal ? "terminal_mission_no_continuation" : unblockCap ? "owner_unblock_anchor_cap_exhausted" : "localized mechanical backstop",
      reasonCode: eventType, correlationId: anchorIssueId, idempotencyKey: `${eventType}:${key}`, payload,
    });
    const created = await createMissionOwnerHumanInputDecisionCard(db, {
      companyId: w.companyId, missionId: w.missionId, decisionEventId, decision: "escalate",
      ownerActionIssueId: cardIssueId, ownerActionIssueStatus: "in_progress",
      requestedByAgentId: w.agentId, actorType: "system",
      reason: "수집 대상이 없는 페이지(404)라 자동 복구를 멈췄습니다.",
      evidence: "mechanical-backstop", issueTitle: "Oversight", issueIdentifier: key,
      sourceIssueId: w.sourceIssueId, workflowRunId: w.workflowRunId,
    });
    return created.decision.id;
  }

  const cardsFor = (w: World) => db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));

  it("supersedes a localized unblock-cap mechanical card when the owner posts concrete structured options", async () => {
    const w = await seedWorld();
    const mechanicalId = await seedMechanicalCard(w, "mission_owner_unblock_cap_escalation", "cap-1");
    const response = await post(w, keyed("owner-concrete-1"));
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const rows = await cardsFor(w);
    expect(rows.find((card) => card.id === mechanicalId)?.status).toBe("cancelled");
    const pending = rows.filter((card) => card.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(response.body.operatorDecisionId);
    expect(pending[0]!.definition.options.map((option) => option.id)).toEqual(["cancel-mission", "replan-mission"]);
    const cancellation = await db.select().from(activityLog).where(eq(activityLog.companyId, w.companyId));
    expect(cancellation.some((row) => row.entityId === mechanicalId
      && (row.details as { reason?: string }).reason === SUPERSEDE_SYSTEM_BACKSTOP_REASON)).toBe(true);
  });

  it("supersedes dead-target and terminal mechanical cards for an unkeyed concrete owner escalation", async () => {
    const w = await seedWorld();
    const secondAnchor = randomUUID();
    const sourceIssueId = randomUUID();
    await db.insert(issues).values({
      id: sourceIssueId, companyId: w.companyId, missionId: w.missionId, title: "source work", status: "blocked",
    });
    await db.insert(issues).values({
      id: secondAnchor, companyId: w.companyId, missionId: w.missionId, title: "[UNBLOCK] second", status: "in_progress",
      originKind: "mission_main_executor_unblock", originId: sourceIssueId, assigneeAgentId: w.agentId,
    });
    const deadTargetId = await seedMechanicalCard(w, "mission_owner_dead_target_escalation", "dead-1");
    const terminalId = await seedMechanicalCard(w, "terminal_mission_human_operator_report", "terminal-1", secondAnchor);
    const response = await post(w, { decision: "escalate", reason: CONCRETE_REASON, structuredOptions: OWNER_OPTIONS });
    expect(response.status, JSON.stringify(response.body)).toBe(201);

    const rows = await cardsFor(w);
    expect(rows.find((card) => card.id === deadTargetId)?.status).toBe("cancelled");
    expect(rows.find((card) => card.id === terminalId)?.status).toBe("cancelled");
    const pending = rows.filter((card) => card.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).toBe(response.body.operatorDecisionId);
    expect(pending[0]!.sourceContext.missionOwnerHumanInput?.repeatCount ?? 0).toBe(0);
  });

  it("still rejects a second keyed owner submission while an owner-authored moi2 card is pending", async () => {
    const w = await seedWorld();
    const first = await post(w, keyed("owner-authored-1"));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await post(w, {
      ...keyed("owner-authored-2"),
      humanRequest: { schemaVersion: 1, requestKey: "owner-authored-2", expectedCurrentLifetimeId: first.body.lifetimeId },
    });
    expect(second.status, JSON.stringify(second.body)).toBe(422);
    expect(second.body.details.code).toBe("mission_owner_human_input_card_pending");
    expect((await cardsFor(w)).filter((card) => card.status === "pending")).toHaveLength(1);
  });

  it("rolls back mechanical withdrawal when owner card creation fails inside the transaction", async () => {
    const w = await seedWorld();
    const mechanicalId = await seedMechanicalCard(w, "mission_owner_unblock_cap_escalation", "rollback-1");
    await expect(createMissionOwnerHumanInputDecisionCard(db, {
      companyId: w.companyId,
      missionId: w.missionId,
      decisionEventId: randomUUID(),
      lifetimeId: randomUUID(),
      allowSupersedeFallback: true,
      decision: "escalate",
      ownerActionIssueId: w.issueId,
      ownerActionIssueStatus: "in_progress",
      requestedByAgentId: randomUUID(),
      actorType: "agent",
      reason: CONCRETE_REASON,
      evidence: w.evidence,
      issueTitle: "Oversight",
      issueIdentifier: "rollback-1",
    })).rejects.toThrow();
    const [mechanical] = await db.select().from(operatorDecisions).where(eq(operatorDecisions.id, mechanicalId));
    expect(mechanical!.status).toBe("pending");
  });
});
