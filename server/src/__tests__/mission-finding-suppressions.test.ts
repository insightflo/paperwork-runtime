import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, agents, authUsers, companies, companyMemberships, createDb,
  issueComments, issues, missionFindingSuppressions, missions,
} from "@paperwork/db";
import { errorHandler } from "../middleware/error-handler.js";
import { missionPlanTemplateRoutes } from "../routes/mission-plan-templates.js";
import {
  filterSuppressedMissionFindings,
  listMissionFindingSuppressions,
} from "../services/missions/mission-finding-suppressions.js";
import { buildMissionSupervisionContext } from "../services/missions/mission-supervision-context.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";
import { runMissionPostLoopPhases } from "../services/missions/supervision-post-loop-phases.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

type Actor = Express.Request["actor"];

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let currentActor: Actor = { type: "none" };
let app: express.Express;

const [companyA, companyB, agentA, agentB, missionA, missionB, oversightIssueA] =
  Array.from({ length: 7 }, () => randomUUID());
const memberAId = `member-a-${randomUUID()}`;
const viewerAId = `viewer-a-${randomUUID()}`;
const memberBId = `member-b-${randomUUID()}`;

const memberAActor: Actor = { type: "board", userId: memberAId, companyIds: [companyA], isInstanceAdmin: false, source: "session" };
const viewerAActor: Actor = { type: "board", userId: viewerAId, companyIds: [companyA], isInstanceAdmin: false, source: "session" };
const memberBActor: Actor = { type: "board", userId: memberBId, companyIds: [companyB], isInstanceAdmin: false, source: "session" };

const pathFor = (companyId: string, missionId: string, suffix = "") =>
  `/api/companies/${companyId}/missions/${missionId}/finding-suppressions${suffix}`;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("mfs-svc-");
  db = createDb(temp.connectionString);
  const now = new Date();
  await db.insert(companies).values([
    { id: companyA, name: "Suppress Svc Co A", issuePrefix: "SSCA" },
    { id: companyB, name: "Suppress Svc Co B", issuePrefix: "SSCB" },
  ]);
  await db.insert(authUsers).values([
    { id: memberAId, name: "Member A", email: `${memberAId}@test.local`, createdAt: now, updatedAt: now },
    { id: viewerAId, name: "Viewer A", email: `${viewerAId}@test.local`, createdAt: now, updatedAt: now },
    { id: memberBId, name: "Member B", email: `${memberBId}@test.local`, createdAt: now, updatedAt: now },
  ]);
  await db.insert(companyMemberships).values([
    { companyId: companyA, principalType: "user", principalId: memberAId, membershipRole: "member", status: "active" },
    { companyId: companyA, principalType: "user", principalId: viewerAId, membershipRole: "viewer", status: "active" },
    { companyId: companyB, principalType: "user", principalId: memberBId, membershipRole: "member", status: "active" },
  ]);
  await db.insert(agents).values([
    { id: agentA, companyId: companyA, name: "Owner A" },
    { id: agentB, companyId: companyB, name: "Owner B" },
  ]);
  await db.insert(missions).values([
    { id: missionA, companyId: companyA, ownerAgentId: agentA, title: "Mission A", status: "active" },
    { id: missionB, companyId: companyB, ownerAgentId: agentB, title: "Mission B", status: "active" },
  ]);
  await db.insert(issues).values({
    id: oversightIssueA, companyId: companyA, missionId: missionA,
    title: "Oversight A", status: "in_progress", priority: "medium",
    assigneeAgentId: agentA, originKind: "mission_oversight", originId: missionA,
  });

  app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = currentActor; next(); });
  app.use("/api", missionPlanTemplateRoutes(db));
  app.use(errorHandler);
}, 60_000);

beforeEach(async () => {
  currentActor = memberAActor;
  await db.delete(missionFindingSuppressions);
  await db.delete(activityLog);
  await db.delete(issueComments).where(eq(issueComments.issueId, oversightIssueA));
});

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

describe("mission finding suppressions service, routes, and supervision filter", () => {
  it("1. enforces operational-noise allowlist on write and blocks out-of-band safety rows on read", async () => {
    const created = await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "stale_execution_unit", ttlHours: 4, reason: "known batch wait" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      companyId: companyA, missionId: missionA, findingCode: "stale_execution_unit",
      findingKey: "", reason: "known batch wait", createdByActorType: "user", createdByActorId: memberAId,
    });

    const auditRows = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyA), eq(activityLog.action, "mission.finding_suppression.upserted"),
    ));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.entityId).toBe(created.body.id);

    for (const blocked of ["approval_required", "rule_mismatch", "dispatch_missing_step", "unknown_noise_code"]) {
      const res = await request(app).post(pathFor(companyA, missionA)).send({ findingCode: blocked, ttlHours: 2 });
      expect(res.status).toBe(400);
    }

    // Defense-in-depth: out-of-band SQL row for approval_required must NEVER suppress or appear in listings.
    await db.insert(missionFindingSuppressions).values({
      companyId: companyA, missionId: missionA, findingCode: "approval_required",
      findingKey: "", suppressedUntil: new Date(Date.now() + 3_600_000),
    });

    const filtered = await filterSuppressedMissionFindings(db, companyA, missionA, [
      "approval_required: rule-1 requires owner approval",
      "stale_execution_unit: unit=step-1",
    ]);
    expect(filtered).toEqual({
      visibleFindings: ["approval_required: rule-1 requires owner approval"],
      suppressedCount: 1,
    });

    const listedActive = await listMissionFindingSuppressions(db, companyA, missionA);
    const listedAll = await listMissionFindingSuppressions(db, companyA, missionA, { includeInactive: true });
    expect(listedActive.map((r) => r.findingCode)).toEqual(["stale_execution_unit"]);
    expect(listedAll.map((r) => r.findingCode)).toEqual(["stale_execution_unit"]);
  });

  it("2. handles DB-clock TTL extension, expiry, idempotent soft-revoke, re-suppress, and fail-open", async () => {
    const first = await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "repeated_no_action_waiting", ttlHours: 1 });
    expect(first.status).toBe(201);

    const extended = await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "repeated_no_action_waiting", ttlHours: 6, reason: "extended" });
    expect(extended.status).toBe(201);
    expect(extended.body.id).toBe(first.body.id);
    expect(new Date(extended.body.suppressedUntil).getTime()).toBeGreaterThan(new Date(first.body.suppressedUntil).getTime());

    const rowsInDb = await db.select().from(missionFindingSuppressions)
      .where(and(eq(missionFindingSuppressions.companyId, companyA), eq(missionFindingSuppressions.missionId, missionA)));
    expect(rowsInDb).toHaveLength(1);

    // Backdate expiry -> visibility restored & hidden from default GET
    await db.update(missionFindingSuppressions)
      .set({ suppressedUntil: sql`now() - interval '2 minutes'` })
      .where(eq(missionFindingSuppressions.id, first.body.id));
    expect((await filterSuppressedMissionFindings(db, companyA, missionA, ["repeated_no_action_waiting: issue=1"])).visibleFindings)
      .toEqual(["repeated_no_action_waiting: issue=1"]);
    expect((await request(app).get(pathFor(companyA, missionA))).body.suppressions).toHaveLength(0);
    expect((await request(app).get(`${pathFor(companyA, missionA)}?includeInactive=true`)).body.suppressions).toHaveLength(1);

    // Re-extend, then DELETE twice (2nd DELETE idempotent, no duplicate audit)
    await request(app).post(pathFor(companyA, missionA)).send({ findingCode: "repeated_no_action_waiting", ttlHours: 4 });
    const del1 = await request(app).delete(pathFor(companyA, missionA, `/${first.body.id}`));
    expect(del1.status).toBe(200);
    expect(del1.body.revokedAt).toBeTruthy();
    const del2 = await request(app).delete(pathFor(companyA, missionA, `/${first.body.id}`));
    expect(del2.status).toBe(200);

    const revokeAudits = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyA), eq(activityLog.action, "mission.finding_suppression.revoked"),
    ));
    expect(revokeAudits).toHaveLength(1);

    // Re-suppress clears revoked_at
    const revived = await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "repeated_no_action_waiting", ttlHours: 2 });
    expect(revived.status).toBe(201);
    expect(revived.body.revokedAt).toBeNull();

    // Fail-open on DB read failure + 0-query short-circuit on empty findings
    const throwingDb = { select: () => { throw new Error("simulated db outage"); } } as unknown as typeof db;
    expect(await filterSuppressedMissionFindings(throwingDb, companyA, missionA, [])).toEqual({ visibleFindings: [], suppressedCount: 0 });
    expect(await filterSuppressedMissionFindings(throwingDb, companyA, missionA, ["stale_execution_unit: unit=x"])).toEqual({
      visibleFindings: ["stale_execution_unit: unit=x"], suppressedCount: 0,
    });
  });

  it("3. enforces exact findingKey match with zero substring over-matching", async () => {
    const sample = ["stale_execution_unit: unit=step-a", "stale_execution_unit: unit=step-b"];
    const wildcard = await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "stale_execution_unit", findingKey: "", ttlHours: 2 });
    expect(wildcard.status).toBe(201);
    expect(await filterSuppressedMissionFindings(db, companyA, missionA, sample))
      .toEqual({ visibleFindings: [], suppressedCount: 2 });

    await request(app).delete(pathFor(companyA, missionA, `/${wildcard.body.id}`));

    // Prefix substring "unit=step" MUST NOT match "unit=step-a"
    await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "stale_execution_unit", findingKey: "unit=step", ttlHours: 2 });
    expect(await filterSuppressedMissionFindings(db, companyA, missionA, sample))
      .toEqual({ visibleFindings: sample, suppressedCount: 0 });

    // Exact detail "unit=step-a" suppresses ONLY step-a
    await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "stale_execution_unit", findingKey: "unit=step-a", ttlHours: 2 });
    expect(await filterSuppressedMissionFindings(db, companyA, missionA, sample))
      .toEqual({ visibleFindings: ["stale_execution_unit: unit=step-b"], suppressedCount: 1 });
  });

  it("4. filters only oversight comment publication in runMissionPostLoopPhases while keeping authoritative findings", async () => {
    const noise = "stale_execution_unit: unit=step-1";
    const safety = "approval_required: rule-9 requires owner approval";
    await request(app)
      .post(pathFor(companyA, missionA))
      .send({ findingCode: "stale_execution_unit", findingKey: "unit=step-1", ttlHours: 3 });

    const runPostLoop = async (findings: string[]) => {
      const context = await buildMissionSupervisionContext(db, { missionId: missionA });
      const oversightIssue = context.missionIssueById.get(oversightIssueA);
      if (!oversightIssue) throw new Error("Missing seeded oversight issue");
      return runMissionPostLoopPhases({
        db, deps: {}, ownerActions: createOwnerActions({ db, deps: {} }),
        input: { applySafeActions: false }, context, governanceEvidenceLines: [],
        oversightIssue, now: new Date("2026-12-13T10:00:00Z"), staleAfterMs: 7_200_000,
        findings: [...findings], recommendations: [], addRecommendation: () => {},
        appliedActions: [], recoveryOutcomes: [], canonicalTerminalOwnerAction: null,
        terminalReportGroups: new Map(), tryEmitTerminalReport: async () => false,
        qaCapOwnerActionByWorkflowRunId: new Map(), qaCapPendingWorkflowRunIds: new Set(),
        planSubmissionMissingCandidate: null,
      });
    };

    const suppressedOnly = await runPostLoop([noise]);
    expect(suppressedOnly.commented).toBe(false);
    expect(suppressedOnly.findings).toEqual([noise]);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, oversightIssueA))).toHaveLength(0);

    const mixed = await runPostLoop([noise, safety]);
    expect(mixed.commented).toBe(true);
    expect(mixed.findings).toEqual([noise, safety]);
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, oversightIssueA));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(safety);
    expect(comments[0]?.body).not.toContain(noise);
  });

  it("5. enforces 401/403 authz ordering before 400 validation and isolates cross-tenant missionIds with 404", async () => {
    const invalidBody = { findingCode: "approval_required", ttlHours: -5 };

    // (a) Unauthenticated none + invalid body -> 401
    currentActor = { type: "none" };
    expect((await request(app).post(pathFor(companyA, missionA)).send(invalidBody)).status).toBe(401);
    expect((await request(app).get(pathFor(companyA, missionA))).status).toBe(401);

    // (b) Real viewer in Company A + invalid body -> 403 (while GET succeeds with 200)
    currentActor = viewerAActor;
    expect((await request(app).post(pathFor(companyA, missionA)).send(invalidBody)).status).toBe(403);
    expect((await request(app).delete(pathFor(companyA, missionA, `/${randomUUID()}`))).status).toBe(403);
    expect((await request(app).get(pathFor(companyA, missionA))).status).toBe(200);

    // (c) Company B member hitting Company A path -> 403
    currentActor = memberBActor;
    expect((await request(app).get(pathFor(companyA, missionA))).status).toBe(403);
    expect((await request(app).post(pathFor(companyA, missionA)).send({ findingCode: "stale_execution_unit", ttlHours: 1 })).status).toBe(403);

    // (d) Company A member hitting Company B's missionId or non-existent UUID on Company A path -> 404
    currentActor = memberAActor;
    expect((await request(app).get(pathFor(companyA, missionB))).status).toBe(404);
    expect((await request(app).post(pathFor(companyA, missionB)).send({ findingCode: "stale_execution_unit", ttlHours: 1 })).status).toBe(404);
    expect((await request(app).get(pathFor(companyA, randomUUID()))).status).toBe(404);
    expect((await request(app).post(pathFor(companyA, randomUUID())).send({ findingCode: "stale_execution_unit", ttlHours: 1 })).status).toBe(404);
  });
});
