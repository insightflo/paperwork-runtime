import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents, companies, createDb, issues, missions, operatorDecisions, type Db,
} from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { logger } from "../middleware/logger.js";
import type { MissionRow } from "../services/missions.js";
import {
  createOwnerUnblockCapEscalationCard,
  ensureOwnerUnblockCapEscalation,
  type OwnerUnblockCapEscalation,
} from "../services/missions/owner-unblock-cap-escalation.js";
import { buildHumanInputDecisionCardRequestKey } from "../services/missions/mission-owner-human-input-card.js";
import type { IssueRow } from "../services/missions/shared-types.js";
import { MAX_SOURCE_ANCHORS } from "../services/missions/unblock-source-eligibility.js";

vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));
vi.mock("../services/heartbeat.js", () => ({ heartbeatService: () => ({ wakeup: vi.fn() }) }));

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type CardRow = typeof operatorDecisions.$inferSelect;

function cardSnapshot(card: CardRow) {
  return {
    requestHash: card.requestHash,
    status: card.status,
    updatedAt: card.updatedAt.toISOString(),
    sourceContext: card.sourceContext,
    definition: card.definition,
  };
}

function expectGuardInfo(infoSpy: ReturnType<typeof vi.spyOn>, input: {
  existingDecisionId: string; existingStatus: string; requestKey: string;
}) {
  expect(infoSpy).toHaveBeenCalledWith(expect.objectContaining({
    event: "cap_escalation_card_exists",
    existingDecisionId: input.existingDecisionId,
    existingStatus: input.existingStatus,
    requestKey: input.requestKey,
  }), expect.any(String));
}

describeDb("owner unblock cap escalation request-key conflict guard", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("owner-cap-conflict-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await database?.cleanup(); });
  beforeEach(() => {
    warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  });
  afterEach(() => { warnSpy.mockRestore(); infoSpy.mockRestore(); });

  async function seedWorld() {
    const key = randomUUID().slice(0, 8);
    const [company] = await db.insert(companies).values({
      name: `CP4-${key}`, issuePrefix: `P${key.slice(0, 5)}`,
    }).returning();
    const companyId = company.id;
    const [ownerAgent] = await db.insert(agents).values({ companyId, name: `owner-${key}` }).returning();
    const [mission] = await db.insert(missions).values({
      companyId, ownerAgentId: ownerAgent.id, title: `mission-${key}`, status: "active",
    }).returning();
    const [oversight] = await db.insert(issues).values({
      companyId, missionId: mission.id, title: `oversight-${key}`, status: "todo",
      assigneeAgentId: ownerAgent.id, originKind: "mission_main_executor_oversight", originId: mission.id,
    }).returning();
    const [source] = await db.insert(issues).values({
      companyId, missionId: mission.id, title: `source-${key}`, status: "blocked",
      originKind: "workflow_execution",
    }).returning();
    const [latestAnchor] = await db.insert(issues).values({
      companyId, missionId: mission.id, title: `anchor-${key}`, status: "done",
      assigneeAgentId: ownerAgent.id, originKind: "mission_main_executor_unblock", originId: source.id,
    }).returning();
    return { companyId, ownerAgent, mission, oversight, source, latestAnchor };
  }
  type World = Awaited<ReturnType<typeof seedWorld>>;

  async function produceFirstCard(w: World) {
    const escalation = await ensureOwnerUnblockCapEscalation(db, {
      mission: w.mission, source: w.source, latestAnchor: w.latestAnchor,
      visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null,
    });
    expect(escalation).not.toBeNull();
    await createOwnerUnblockCapEscalationCard(db, { mission: w.mission, source: w.source, escalation: escalation! });
    const requestKey = buildHumanInputDecisionCardRequestKey(escalation!.decisionEventId);
    const rows = await db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, w.companyId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestKey, sourceId: escalation!.decisionEventId, status: "pending", issueId: w.oversight.id,
    });
    return { escalation: escalation!, card: rows[0]!, requestKey };
  }

  function changedEscalation(escalation: OwnerUnblockCapEscalation): OwnerUnblockCapEscalation {
    return {
      ...escalation,
      latestAnchor: { ...escalation.latestAnchor, id: randomUUID(), identifier: `CHANGED-${randomUUID().slice(0, 4)}` },
      visibleAnchors: escalation.visibleAnchors + 1,
      claimed: false,
    };
  }

  async function rowsFor(companyId: string) {
    return db.select().from(operatorDecisions).where(eq(operatorDecisions.companyId, companyId));
  }

  it("creates the first moi1 card, then leaves it untouched when a changed pending repeat arrives", async () => {
    const w = await seedWorld();
    const first = await produceFirstCard(w);
    expect(first.card.requestKey).toBe(`moi1:${first.escalation.decisionEventId}`);
    const before = cardSnapshot(first.card);
    warnSpy.mockClear(); infoSpy.mockClear();

    await expect(createOwnerUnblockCapEscalationCard(db, {
      mission: w.mission, source: w.source, escalation: changedEscalation(first.escalation),
    })).resolves.toBeUndefined();

    const rows = await rowsFor(w.companyId);
    expect(rows).toHaveLength(1);
    expect(cardSnapshot(rows[0]!)).toEqual(before);
    expect(warnSpy).not.toHaveBeenCalled();
    expectGuardInfo(infoSpy, {
      existingDecisionId: first.card.id, existingStatus: "pending", requestKey: first.requestKey,
    });
  });

  it.each(["cancelled", "resolved"] as const)("does not recreate over a changed %s card", async (status) => {
    const w = await seedWorld();
    const first = await produceFirstCard(w);
    if (status === "cancelled") {
      await db.update(operatorDecisions).set({ status, cancelledAt: new Date(), updatedAt: new Date() })
        .where(eq(operatorDecisions.id, first.card.id));
    } else {
      await db.update(operatorDecisions).set({
        status, resolvedAt: new Date(), resolvedByUserId: "board-user", updatedAt: new Date(),
        result: { actionId: "submit", outcome: "submit", selectedOptionIds: ["replan-mission"], comment: null },
      }).where(eq(operatorDecisions.id, first.card.id));
    }
    const before = cardSnapshot((await rowsFor(w.companyId))[0]!);
    warnSpy.mockClear(); infoSpy.mockClear();

    await expect(createOwnerUnblockCapEscalationCard(db, {
      mission: w.mission, source: w.source, escalation: changedEscalation(first.escalation),
    })).resolves.toBeUndefined();

    const rows = await rowsFor(w.companyId);
    expect(rows).toHaveLength(1);
    expect(cardSnapshot(rows[0]!)).toEqual(before);
    expect(warnSpy).not.toHaveBeenCalled();
    expectGuardInfo(infoSpy, {
      existingDecisionId: first.card.id, existingStatus: status, requestKey: first.requestKey,
    });
  });

  it("keeps the guard company-scoped when another company already has the same request key", async () => {
    const w = await seedWorld();
    const other = await seedWorld();
    const escalation = await ensureOwnerUnblockCapEscalation(db, {
      mission: w.mission, source: w.source, latestAnchor: w.latestAnchor,
      visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null,
    });
    expect(escalation).not.toBeNull();
    const requestKey = buildHumanInputDecisionCardRequestKey(escalation!.decisionEventId);
    await db.insert(operatorDecisions).values({
      companyId: other.companyId, requestKey, requestHash: "foreign-company-row", interactionType: "single_select",
      title: "foreign company card", description: "", sourceType: "mission_owner_human_input", sourceId: randomUUID(),
      sourceContext: { missionId: other.mission.id, workflowId: null, workflowRunId: null, artifactRefs: [] },
      requestedByAgentId: other.ownerAgent.id,
      definition: { options: [], actions: [], selection: null,
        comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 }, approvedScope: [], forbiddenScope: [] },
      continuationMode: "issue_current_assignee",
    });

    await createOwnerUnblockCapEscalationCard(db, { mission: w.mission, source: w.source, escalation: escalation! });

    expect(await rowsFor(w.companyId)).toHaveLength(1);
    expect(await rowsFor(other.companyId)).toHaveLength(1);
    expect((await rowsFor(w.companyId))[0]).toMatchObject({ requestKey, status: "pending" });
  });
});

describe("owner unblock cap escalation guard with non-runtime statuses", () => {
  it("treats even an expired existing row as authoritative and never reaches card creation", async () => {
    const existing = { id: randomUUID(), status: "expired" };
    const limit = vi.fn().mockResolvedValue([existing]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    const select = vi.fn(() => ({ from }));
    const fakeDb = { select } as unknown as Db;
    const mission = { id: randomUUID(), companyId: randomUUID(), ownerAgentId: randomUUID() } as unknown as MissionRow;
    const source = { id: randomUUID(), identifier: "SRC-1" } as unknown as IssueRow;
    const oversight = { id: randomUUID(), status: "todo", title: "oversight", identifier: "OV-1" } as unknown as IssueRow;
    const escalation: OwnerUnblockCapEscalation = {
      decisionEventId: randomUUID(), oversightIssue: oversight, latestAnchor: oversight,
      visibleAnchors: MAX_SOURCE_ANCHORS, workflowRunId: null, claimed: false,
    };
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      await expect(createOwnerUnblockCapEscalationCard(fakeDb, { mission, source, escalation })).resolves.toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
      expectGuardInfo(infoSpy, {
        existingDecisionId: existing.id, existingStatus: "expired",
        requestKey: buildHumanInputDecisionCardRequestKey(escalation.decisionEventId),
      });
    } finally {
      warnSpy.mockRestore(); infoSpy.mockRestore();
    }
  });
});
