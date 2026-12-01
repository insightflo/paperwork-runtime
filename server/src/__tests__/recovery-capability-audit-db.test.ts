import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  capabilityEvents,
  companies,
  createDb,
  inspectMigrations,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  DEFAULT_RECOVERY_CAPABILITY_TTL_MS,
  createDurableCapabilityAuditSink,
  createRecoveryCapabilityService,
  type RecoveryCapabilityAuditEvent,
} from "../services/recovery/recovery-capability.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("capability-audit-db-");
  db = createDb(temp.connectionString);
}, 180_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

async function seedScope() {
  const [company] = await db.insert(companies).values({
    name: `Capability Audit ${randomUUID()}`,
    issuePrefix: `CA${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  }).returning();
  const [agent] = await db.insert(agents).values({
    companyId: company.id,
    name: "capability-audit-owner",
    status: "idle",
  }).returning();
  const [mission] = await db.insert(missions).values({
    companyId: company.id,
    ownerAgentId: agent.id,
    title: "Capability audit mission",
  }).returning();
  const [workflow] = await db.insert(workflowDefinitions).values({
    companyId: company.id,
    name: "Capability audit workflow",
  }).returning();
  const [run] = await db.insert(workflowRuns).values({
    workflowId: workflow.id,
    companyId: company.id,
    missionId: mission.id,
    triggeredBy: "capability-audit-test",
  }).returning();
  const [stepRun] = await db.insert(workflowStepRuns).values({
    workflowRunId: run.id,
    stepId: "audit-step",
  }).returning();
  return { company, mission, stepRun };
}

describe("capability_events durable audit", () => {
  it("applies the additive migration on a fresh embedded PostgreSQL database", async () => {
    const state = await inspectMigrations(temp.connectionString);
    expect(state.status).toBe("upToDate");

    const columns = await db.execute(sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'capability_events'
      ORDER BY ordinal_position
    `);
    expect(columns.map((row) => row.column_name)).toEqual([
      "id",
      "company_id",
      "mission_id",
      "step_run_id",
      "action",
      "actor",
      "risk_class",
      "outcome",
      "reason",
      "request_key",
      "created_at",
    ]);
  });

  it("writes issued, consumed, denied, and expired rows through the service default sink", async () => {
    const scope = await seedScope();
    let nowMs = 1_733_000_000_000;
    const service = createRecoveryCapabilityService({ db, now: () => new Date(nowMs) });
    const issueInput = {
      companyId: scope.company.id,
      missionId: scope.mission.id,
      stepRunId: scope.stepRun.id,
      actionType: "cms.intent.reapply",
      optionId: "opt-12ab34cd",
      actor: { type: "lead", id: "lead-t155" },
      reason: "durable audit probe",
    } as const;

    const denied = await service.issue({ ...issueInput, actionType: "restart-workflow-from-start" });
    expect(denied).toMatchObject({ status: 403, code: "approver_not_allowed" });

    const issued = await service.issue(issueInput);
    expect(issued.status).toBe(201);
    if (issued.status !== 201) throw new Error("issue failed");
    const consumed = await service.consume({
      token: issued.capability.token,
      companyId: scope.company.id,
      missionId: scope.mission.id,
      stepRunId: scope.stepRun.id,
      actionType: "cms.intent.reapply",
      actor: { type: "system", id: "workflow-worker" },
      reason: "consume durable capability",
    });
    expect(consumed.status).toBe(200);

    const expiring = await service.issue({ ...issueInput, optionId: "opt-34cd56ef" });
    expect(expiring.status).toBe(201);
    if (expiring.status !== 201) throw new Error("second issue failed");
    nowMs += DEFAULT_RECOVERY_CAPABILITY_TTL_MS + 1;
    const expired = await service.consume({
      token: expiring.capability.token,
      companyId: scope.company.id,
      missionId: scope.mission.id,
      stepRunId: scope.stepRun.id,
      actionType: "cms.intent.reapply",
      actor: { type: "system", id: "workflow-worker" },
      reason: "expired durable capability",
    });
    expect(expired).toMatchObject({ status: 410, code: "capability_expired" });

    const rows = await db.select().from(capabilityEvents).where(eq(capabilityEvents.companyId, scope.company.id));
    expect(rows.map((row) => row.outcome).sort()).toEqual(["consumed", "denied", "expired", "issued", "issued"]);
    expect(rows.some((row) => row.outcome === "issued" && row.action === "cms.intent.reapply" && row.riskClass === "low")).toBe(true);
    expect(rows.every((row) => row.companyId === scope.company.id && row.missionId === scope.mission.id && row.stepRunId === scope.stepRun.id)).toBe(true);
    expect(rows.every((row) => row.requestKey.length > 0)).toBe(true);
  });

  it("collapses duplicate request_key+outcome writes to one row", async () => {
    const scope = await seedScope();
    const sink = createDurableCapabilityAuditSink(db);
    const event: RecoveryCapabilityAuditEvent = {
      eventType: "reject",
      result: "denied",
      capabilityId: null,
      companyId: scope.company.id,
      missionId: scope.mission.id,
      stepRunId: scope.stepRun.id,
      actionType: "cms.intent.reapply",
      riskClass: "low",
      optionId: "opt-12ab34cd",
      approvedBy: null,
      actor: { type: "lead", id: "lead-t155" },
      reason: "duplicate delivery probe",
      requestKey: `duplicate-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      code: "approver_not_allowed",
    };

    await sink(event);
    await sink(event);
    await sink({ ...event, result: "expired" });

    const rows = await db.select().from(capabilityEvents).where(eq(capabilityEvents.requestKey, event.requestKey));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.outcome).sort()).toEqual(["denied", "expired"]);
  });

  it("keeps an injected audit sink authoritative for tests", async () => {
    const seen: RecoveryCapabilityAuditEvent[] = [];
    const service = createRecoveryCapabilityService({ auditSink: (event) => { seen.push(event); } });

    const result = await service.issue({
      companyId: "company-1",
      missionId: "mission-1",
      stepRunId: "step-run-1",
      actionType: "cms.intent.reapply",
      optionId: "opt-12ab34cd",
      actor: { type: "lead", id: "lead-t155" },
      reason: "injected sink probe",
    });

    expect(result.status).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ result: "issued", actionType: "cms.intent.reapply", reason: "injected sink probe" });
  });
});
