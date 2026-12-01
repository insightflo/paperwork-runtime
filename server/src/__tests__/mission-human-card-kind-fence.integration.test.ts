import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, workflowTransitionEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { operatorDecisionWriteService } from "../services/operator-decisions-write.js";
import { emitMissionOwnerChoiceCard } from "../services/missions/owner-choice-card-emit.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

const definition = {
  options: [{ id: "one", label: "One", description: null, facts: [], evidenceRefs: [] }],
  actions: [{ id: "choose", label: "Choose", outcome: "submit" as const, tone: "primary" as const, requiresSelection: true }],
  selection: { min: 1, max: 1 },
  comment: { mode: "optional" as const, label: "Note", placeholder: null, maxLength: 100 },
  approvedScope: [], forbiddenScope: [],
  humanReview: {
    schemaVersion: "human-review-v1" as const,
    decisionSubject: "Choose",
    evidence: [{ label: "Issue", href: "/issues/x", location: "issue" }],
    interpretation: "A bounded human choice is required.",
    impact: { ifApproved: "Runs.", ifRejected: "Stops.", ifWrong: "Wrong path." },
    unresolvedFacts: [], questions: ["Choose?"], recommendedNextStep: "Choose one.", requiredReviewer: "Human Operator",
  },
};

function cardInput(input: {
  requestKey: string; missionId: string; issueId: string; decisionEventId: string;
}) {
  return {
    schemaVersion: 1 as const, requestKey: input.requestKey, priority: "high" as const,
    interactionType: "single_select" as const, title: "Choose", description: "Choose one",
    sourceType: "mission_owner_human_input", sourceId: input.decisionEventId,
    sourceContext: {
      missionId: input.missionId, workflowId: null, workflowRunId: null, artifactRefs: [],
      targetSnapshot: { issueId: input.issueId, issueStatus: "blocked" },
    },
    definition, issueId: input.issueId, continuationMode: "issue_current_assignee" as const,
  };
}

describeDb("mission human card kind/target fence", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mission-human-kind-fence-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await db.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  async function seedWorld(prefix: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const missionId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: `Fence ${prefix}`, issuePrefix: `F${prefix}${companyId.slice(0, 3)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: `Agent ${prefix}` });
    await db.insert(missions).values({ id: missionId, companyId, ownerAgentId: agentId, title: `Mission ${prefix}`, status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, missionId, title: `Target ${prefix}`, assigneeAgentId: agentId, status: "blocked" });
    return { companyId, agentId, missionId, issueId };
  }

  async function decisionEvent(input: { companyId: string; missionId: string; decision: string; createdAt: Date }) {
    const id = randomUUID();
    await db.insert(workflowTransitionEvents).values({
      id, companyId: input.companyId, missionId: input.missionId,
      eventType: "mission_owner_decision", layer: "owner_human", decision: input.decision,
      payload: { decision: input.decision }, createdAt: input.createdAt,
    });
    return id;
  }

  it("keeps different kinds pending, withdraws only a proven newer same-kind/target card, and isolates companies", async () => {
    const w = await seedWorld("a");
    const service = operatorDecisionWriteService(db);
    const t0 = new Date("2026-01-01T00:00:00Z");
    const inputEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "request_input", createdAt: t0 });
    const escalateEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "escalate", createdAt: new Date(t0.getTime() + 1_000) });
    const newerInputEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "request_input", createdAt: new Date(t0.getTime() + 2_000) });

    const inputCard = await service.create(w.companyId, cardInput({
      requestKey: "fence-input-old", missionId: w.missionId, issueId: w.issueId, decisionEventId: inputEvent,
    }), { type: "agent", id: w.agentId });
    const escalateCard = await service.create(w.companyId, cardInput({
      requestKey: "fence-escalate", missionId: w.missionId, issueId: w.issueId, decisionEventId: escalateEvent,
    }), { type: "agent", id: w.agentId });
    expect(inputCard.decision.id).not.toBe(escalateCard.decision.id);
    expect((await db.select().from(operatorDecisions).where(eq(operatorDecisions.status, "pending")))).toHaveLength(2);

    const newerInputCard = await service.create(w.companyId, cardInput({
      requestKey: "fence-input-new", missionId: w.missionId, issueId: w.issueId, decisionEventId: newerInputEvent,
    }), { type: "agent", id: w.agentId });
    const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(rows.find((row) => row.id === inputCard.decision.id)).toMatchObject({ status: "cancelled" });
    expect(rows.find((row) => row.id === escalateCard.decision.id)).toMatchObject({ status: "pending" });
    expect(rows.find((row) => row.id === newerInputCard.decision.id)).toMatchObject({ status: "pending" });

    const other = await seedWorld("b");
    const otherEvent = await decisionEvent({ companyId: other.companyId, missionId: other.missionId, decision: "request_input", createdAt: t0 });
    const otherCard = await service.create(other.companyId, cardInput({
      requestKey: "fence-other-company", missionId: other.missionId, issueId: other.issueId, decisionEventId: otherEvent,
    }), { type: "agent", id: other.agentId });
    expect(rows.find((row) => row.id === newerInputCard.decision.id)).toMatchObject({ status: "pending" });
    const [otherRow] = await db.select().from(operatorDecisions).where(and(eq(operatorDecisions.companyId, other.companyId), eq(operatorDecisions.id, otherCard.decision.id)));
    expect(otherRow).toMatchObject({ status: "pending" });
  });

  it("concurrent same-kind/target repeats fold to one card while concurrent different kinds coexist", async () => {
    const w = await seedWorld("c");
    const service = operatorDecisionWriteService(db);
    const at = new Date("2026-01-01T00:00:00Z");
    const inputEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "request_input", createdAt: at });
    const escalateEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "escalate", createdAt: at });
    const [first, second, otherKind] = await Promise.all([
      service.create(w.companyId, cardInput({ requestKey: "race-input-a", missionId: w.missionId, issueId: w.issueId, decisionEventId: inputEvent }), { type: "agent", id: w.agentId }),
      service.create(w.companyId, cardInput({ requestKey: "race-input-b", missionId: w.missionId, issueId: w.issueId, decisionEventId: inputEvent }), { type: "agent", id: w.agentId }),
      service.create(w.companyId, cardInput({ requestKey: "race-escalate", missionId: w.missionId, issueId: w.issueId, decisionEventId: escalateEvent }), { type: "agent", id: w.agentId }),
    ]);
    expect(first.decision.id).toBe(second.decision.id);
    expect(otherKind.decision.id).not.toBe(first.decision.id);
    const pending = await db.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, w.companyId), eq(operatorDecisions.status, "pending"),
    ));
    expect(pending).toHaveLength(2);
    expect(new Set(pending.map((row) => (row.sourceContext as Record<string, unknown>).decisionKind))).toEqual(new Set(["request_input", "escalate"]));
  });
  it("choice writer shares the fence: it preserves a request-input card and folds concurrent choice repeats", async () => {
    const w = await seedWorld("choice");
    const inputEvent = await decisionEvent({ companyId: w.companyId, missionId: w.missionId, decision: "request_input", createdAt: new Date("2026-01-01T00:00:00Z") });
    const inputCard = await operatorDecisionWriteService(db).create(w.companyId, cardInput({
      requestKey: "choice-coexisting-input", missionId: w.missionId, issueId: w.issueId, decisionEventId: inputEvent,
    }), { type: "agent", id: w.agentId });
    const payload = {
      decisionKind: "choice", decisionPoint: "topic_selection", prompt: "Choose a topic",
      options: [
        { id: "alpha", label: "Alpha", summary: "Use alpha" },
        { id: "beta", label: "Beta", summary: "Use beta" },
      ],
    };
    const [choiceA, choiceB] = await Promise.all([
      emitMissionOwnerChoiceCard(db, { companyId: w.companyId, actor: { type: "user", id: "board" }, missionId: w.missionId,
        requestKey: "choice-repeat-a", sourceId: "choice-logical-1", payload }),
      emitMissionOwnerChoiceCard(db, { companyId: w.companyId, actor: { type: "user", id: "board" }, missionId: w.missionId,
        requestKey: "choice-repeat-b", sourceId: "choice-logical-1", payload }),
    ]);
    expect(choiceA.decision.id).toBe(choiceB.decision.id);
    const rows = await db.select().from(operatorDecisions).where(and(
      eq(operatorDecisions.companyId, w.companyId), eq(operatorDecisions.status, "pending"),
    ));
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.id === inputCard.decision.id)).toBe(true);
    expect(new Set(rows.map((row) => (row.sourceContext as Record<string, unknown>).decisionKind))).toEqual(new Set(["request_input", "choice"]));
  });

});
