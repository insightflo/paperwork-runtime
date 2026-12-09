import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, workflowTransitionEvents, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { MAX_SOURCE_ANCHORS } from "../services/missions/unblock-source-eligibility.js";

const heartbeatMock = vi.hoisted(() => ({ wakeup: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: heartbeatMock.wakeup }) }));
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("owner unblock anchor cap liveness", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-unblock-anchor-liveness-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  async function world() {
    const companyId = randomUUID();
    const missionId = randomUUID();
    const ownerAgentId = randomUUID();
    const sourceId = randomUUID();
    const oversightId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Cap liveness", issuePrefix: randomUUID(),
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner", status: "active" });
    const [mission] = await db.insert(missions).values({ id: missionId, companyId,
      ownerAgentId, title: "Blocked source mission", status: "active" }).returning();
    const [source] = await db.insert(issues).values({ id: sourceId, companyId, missionId,
      title: "Blocked source", status: "blocked" }).returning();
    await db.insert(issues).values({ id: oversightId, companyId, missionId,
      title: "Mission oversight", status: "todo", assigneeAgentId: ownerAgentId,
      originKind: "mission_main_executor_oversight" });
    const anchorIds: string[] = [];
    for (const status of ["done", "cancelled", "done"] as const) {
      const id = randomUUID();
      anchorIds.push(id);
      await db.insert(issues).values({ id, companyId, missionId, title: `Terminal anchor ${anchorIds.length}`,
        status, assigneeAgentId: ownerAgentId, originKind: "mission_main_executor_unblock", originId: sourceId });
    }
    return { companyId, missionId, ownerAgentId, sourceId, oversightId, anchorIds,
      mission: mission!, source: source! };
  }

  type World = Awaited<ReturnType<typeof world>>;
  const produce = (w: World) => createOwnerActions({ db, deps: {} }).ensureMainExecutorUnblockIssue(w.mission, w.source);
  const anchors = (w: World) => db.select().from(issues).where(and(
    eq(issues.companyId, w.companyId), eq(issues.originKind, "mission_main_executor_unblock"),
    eq(issues.originId, w.sourceId))).orderBy(issues.id);
  const cards = (w: World) => db.select().from(operatorDecisions)
    .where(eq(operatorDecisions.companyId, w.companyId)).orderBy(operatorDecisions.id);
  const escalationEvents = (w: World) => db.select().from(workflowTransitionEvents).where(and(
    eq(workflowTransitionEvents.companyId, w.companyId),
    eq(workflowTransitionEvents.eventType, "mission_owner_unblock_cap_escalation"))).orderBy(workflowTransitionEvents.id);
  const counts = async (w: World) => ({
    anchors: (await anchors(w)).length,
    cards: (await cards(w)).length,
    escalationEvents: (await escalationEvents(w)).length,
  });

  it("creates exactly one mission-level operator surface once all capped anchors are terminal", async () => {
    const w = await world();
    const produced = await produce(w);
    expect(w.anchorIds).toContain(produced.id);
    expect(await anchors(w)).toHaveLength(MAX_SOURCE_ANCHORS);

    const events = await escalationEvents(w);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ missionId: w.missionId, issueId: produced.id,
      decision: "escalate", reasonCode: "mission_owner_unblock_cap_escalation" });
    expect(events[0]!.payload).toMatchObject({ ownerActionIssueId: produced.id,
      anchorIssueId: w.oversightId, sourceIssueId: w.sourceId, visibleAnchors: MAX_SOURCE_ANCHORS,
      cap: MAX_SOURCE_ANCHORS });

    const createdCards = await cards(w);
    expect(createdCards).toHaveLength(1);
    expect(createdCards[0]).toMatchObject({ status: "pending", issueId: w.oversightId,
      sourceType: "mission_owner_human_input", sourceId: events[0]!.id,
      continuationMode: "issue_current_assignee", requestedByAgentId: w.ownerAgentId });
    expect(createdCards[0]!.sourceContext).toMatchObject({ missionId: w.missionId,
      targetSnapshot: { issueId: w.oversightId } });
    expect(createdCards[0]!.definition.humanReview).toBeTruthy();
    expect(createdCards[0]!.definition.options.map((option) => option.id)).toEqual(expect.arrayContaining([
      "retry-revised-input", "replan-mission", "reassign-owner", "cancel-mission",
    ]));

    const stable = await counts(w);
    await produce(w);
    await produce(w);
    expect(await counts(w)).toEqual(stable);

    await db.update(operatorDecisions).set({ status: "cancelled", cancelledAt: new Date(), updatedAt: new Date() })
      .where(eq(operatorDecisions.id, createdCards[0]!.id));
    await produce(w);
    const afterCancel = await cards(w);
    expect(afterCancel).toHaveLength(1);
    expect(afterCancel[0]).toMatchObject({ id: createdCards[0]!.id, status: "cancelled" });
    expect(await counts(w)).toMatchObject({ anchors: MAX_SOURCE_ANCHORS, cards: 1, escalationEvents: 1 });
  });

  it("does not create another escalation when any mission human card is already pending", async () => {
    const w = await world();
    await db.insert(operatorDecisions).values({
      companyId: w.companyId,
      requestKey: `existing:${randomUUID()}`,
      requestHash: "existing",
      status: "pending",
      interactionType: "single_select",
      title: "Existing human decision",
      description: "",
      sourceType: "mission_owner_human_input",
      sourceId: randomUUID(),
      sourceContext: { missionId: w.missionId, workflowId: null, workflowRunId: null, artifactRefs: [] },
      issueId: w.oversightId,
      requestedByAgentId: w.ownerAgentId,
      definition: { options: [], actions: [], selection: null,
        comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
        approvedScope: [], forbiddenScope: [] },
      continuationMode: "issue_current_assignee",
    });
    const before = await counts(w);
    const produced = await produce(w);
    expect(w.anchorIds).toContain(produced.id);
    expect(await counts(w)).toEqual(before);
    expect(await escalationEvents(w)).toHaveLength(0);
    expect(await cards(w)).toHaveLength(1);
  });
});
