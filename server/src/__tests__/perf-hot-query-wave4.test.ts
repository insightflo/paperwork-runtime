import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  issueWorkProducts,
  issues,
  missions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildMissionExecutionDigest } from "../services/missions/mission-execution-digest.js";
import { createOwnerActions } from "../services/missions/owner-actions.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skip perf hot query wave4 tests: ${support.reason ?? "unsupported"}`);

async function seedMissionScope(db: ReturnType<typeof createDb>) {
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const ownerAgentId = randomUUID();
  const missionId = randomUUID();
  await db.insert(companies).values([
    { id: companyId, name: "Perf Wave4 Co", issuePrefix: `P${companyId.slice(0, 5)}` },
    { id: otherCompanyId, name: "Perf Wave4 Other", issuePrefix: `O${otherCompanyId.slice(0, 5)}` },
  ]);
  await db.insert(agents).values({ id: ownerAgentId, companyId, name: "Owner" });
  await db.insert(missions).values({
    id: missionId,
    companyId,
    ownerAgentId,
    title: "hot query mission",
    status: "completed",
  });
  return { companyId, otherCompanyId, ownerAgentId, missionId };
}

describeEP("perf hot query wave4 regressions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("perf-hot-query-w4-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(issueWorkProducts);
    await db.delete(issues);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  it("scopes mission execution digest issue lookup to the mission company", async () => {
    const scope = await seedMissionScope(db);
    const sameIssueId = randomUUID();
    const foreignIssueId = randomUUID();
    await db.insert(issues).values([
      {
        id: sameIssueId,
        companyId: scope.companyId,
        missionId: scope.missionId,
        title: "same company issue",
        status: "done",
      },
      {
        id: foreignIssueId,
        companyId: scope.otherCompanyId,
        missionId: scope.missionId,
        title: "foreign company issue",
        status: "done",
      },
    ]);
    await db.insert(issueWorkProducts).values([
      {
        companyId: scope.companyId,
        issueId: sameIssueId,
        type: "file",
        provider: "local",
        title: "same company product",
        status: "active",
      },
      {
        companyId: scope.otherCompanyId,
        issueId: foreignIssueId,
        type: "file",
        provider: "local",
        title: "foreign company product",
        status: "active",
      },
    ]);

    const lines = await buildMissionExecutionDigest(db, {
      mission: { id: scope.missionId, companyId: scope.companyId, description: null },
      blockedIssue: { id: sameIssueId, identifier: null, status: "done", assigneeAgentId: null },
    });

    expect(lines.some((line) => line.includes("same company product"))).toBe(true);
    expect(lines.some((line) => line.includes("foreign company product"))).toBe(false);
  });

  it("scopes main executor lookups and oversight settlement to the mission company", async () => {
    const scope = await seedMissionScope(db);
    const correctOversightId = randomUUID();
    const foreignPlanId = randomUUID();
    await db.insert(issues).values([
      {
        id: correctOversightId,
        companyId: scope.companyId,
        missionId: scope.missionId,
        title: "correct oversight",
        status: "in_progress",
        originKind: "mission_main_executor_oversight",
      },
      {
        id: foreignPlanId,
        companyId: scope.otherCompanyId,
        missionId: scope.missionId,
        title: "foreign plan",
        status: "todo",
        originKind: "mission_main_executor_plan",
      },
    ]);
    const mission = await db.select().from(missions).where(eq(missions.id, scope.missionId)).then((rows) => rows[0]!);
    const ownerActions = createOwnerActions({ db, deps: {} });

    expect(await ownerActions.findMainExecutorIssue(mission, "mission_main_executor_plan")).toBeNull();
    expect((await ownerActions.findMainExecutorIssue(mission, "mission_main_executor_oversight"))?.id).toBe(correctOversightId);

    await ownerActions.completeOpenMissionOversightIfSettled(mission, new Date("2026-11-30T00:00:00.000Z"));

    const rows = await db.select().from(issues).where(eq(issues.missionId, scope.missionId));
    expect(rows.find((row) => row.id === correctOversightId)?.status).toBe("done");
    expect(rows.find((row) => row.id === foreignPlanId)?.status).toBe("todo");
  });
});
