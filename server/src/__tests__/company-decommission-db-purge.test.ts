import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agents, assets, companies, companyLogos, createDb,
  executionWorkspaces, goals, heartbeatRuns, issues, projects,
  routines, schedules, workflowDefinitions, workflowRuns, workspaceRuntimeServices,
} from "@paperclipai/db";
import {
  buildCompanyPurgePlan,
  purgeCompanyDbRowsInTx,
  type FkConstraintEdge,
} from "../services/company-decommission/db-purge.js";
import { companyService } from "../services/companies.js";
import { extractRows } from "../services/heartbeat-run-output-retention-shared.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describe("buildCompanyPurgePlan unit topological ordering", () => {
  it("orders child tables before parent tables and detects multi-table cycles", () => {
    const fks: FkConstraintEdge[] = [
      { childTable: "agents", parentTable: "companies", deleteAction: "a", childCols: ["company_id"], parentCols: ["id"], childNotNulls: [true] },
      { childTable: "agents", parentTable: "agents", deleteAction: "a", childCols: ["reports_to"], parentCols: ["id"], childNotNulls: [false] },
      { childTable: "routines", parentTable: "companies", deleteAction: "c", childCols: ["company_id"], parentCols: ["id"], childNotNulls: [true] },
      { childTable: "routines", parentTable: "agents", deleteAction: "a", childCols: ["assignee_agent_id"], parentCols: ["id"], childNotNulls: [true] },
      { childTable: "heartbeat_runs", parentTable: "companies", deleteAction: "a", childCols: ["company_id"], parentCols: ["id"], childNotNulls: [true] },
      { childTable: "heartbeat_runs", parentTable: "agents", deleteAction: "a", childCols: ["agent_id"], parentCols: ["id"], childNotNulls: [true] },
    ];
    const plan = buildCompanyPurgePlan(fks);
    expect(plan.orderedTables.indexOf("routines")).toBeLessThan(plan.orderedTables.indexOf("agents"));
    expect(plan.orderedTables.indexOf("heartbeat_runs")).toBeLessThan(plan.orderedTables.indexOf("agents"));
    expect(plan.selfNullableColsByTable.get("agents")).toEqual(["reports_to"]);

    expect(() =>
      buildCompanyPurgePlan([
        { childTable: "a", parentTable: "companies", deleteAction: "a", childCols: ["company_id"], parentCols: ["id"], childNotNulls: [true] },
        { childTable: "b", parentTable: "companies", deleteAction: "a", childCols: ["company_id"], parentCols: ["id"], childNotNulls: [true] },
        { childTable: "a", parentTable: "b", deleteAction: "a", childCols: ["b_id"], parentCols: ["id"], childNotNulls: [true] },
        { childTable: "b", parentTable: "a", deleteAction: "a", childCols: ["a_id"], parentCols: ["id"], childNotNulls: [true] },
      ]),
    ).toThrow(/Topological FK purge cycle/);
  });
});

describeDb("purgeCompanyDbRowsInTx against real PostgreSQL schema", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decomm-db-purge-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompanyGraph(label: string) {
    const companyId = randomUUID();
    const prefix = label.slice(0, 4).toUpperCase();
    await db.insert(companies).values({ id: companyId, name: `Purge ${label}`, issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    const managerId = randomUUID();
    const workerId = randomUUID();
    await db.insert(agents).values([
      { id: managerId, companyId, name: `${label}-mgr`, role: "ceo" },
      { id: workerId, companyId, name: `${label}-worker`, role: "engineer", reportsTo: managerId },
    ]);
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: `${label}-proj` });
    const parentGoalId = randomUUID();
    const childGoalId = randomUUID();
    await db.insert(goals).values([
      { id: parentGoalId, companyId, title: "Parent Goal" },
      { id: childGoalId, companyId, title: "Child Goal", parentId: parentGoalId },
    ]);
    const parentIssueId = randomUUID();
    const childIssueId = randomUUID();
    await db.insert(issues).values([
      { id: parentIssueId, companyId, title: "Parent Issue", projectId, goalId: childGoalId, assigneeAgentId: workerId },
      { id: childIssueId, companyId, title: "Child Issue", parentId: parentIssueId, projectId, assigneeAgentId: workerId },
    ]);
    const execWsId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: execWsId, companyId, projectId, sourceIssueId: parentIssueId, mode: "isolated_workspace", strategyType: "git_worktree", name: "ws-1",
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: workerId, issueId: childIssueId, status: "succeeded" });
    await db.insert(workspaceRuntimeServices).values({
      id: randomUUID(), companyId, projectId, executionWorkspaceId: execWsId, issueId: childIssueId,
      scopeType: "execution_workspace", serviceName: "svc", status: "stopped", lifecycle: "ephemeral", provider: "local_process", ownerAgentId: workerId, startedByRunId: runId,
    });
    await db.insert(schedules).values({ id: randomUUID(), companyId, agentId: workerId, cronExpression: "0 * * * *" });
    await db.insert(routines).values({ id: randomUUID(), companyId, projectId, assigneeAgentId: workerId, title: "Routine 1" });
    const wfId = randomUUID();
    await db.insert(workflowDefinitions).values({ id: wfId, companyId, name: "wf-1" });
    await db.insert(workflowRuns).values({ id: randomUUID(), companyId, workflowId: wfId, status: "completed", triggeredBy: "board", parentIssueId });
    const assetId = randomUUID();
    await db.insert(assets).values({ id: assetId, companyId, provider: "local_disk", objectKey: `${label}/logo.png`, contentType: "image/png", byteSize: 4, sha256: "abc" });
    await db.insert(companyLogos).values({ companyId, assetId });
    await db.insert(activityLog).values({ companyId, actorType: "user", actorId: "board", action: "company.created", entityType: "company", entityId: companyId });
    return { companyId, workerId, childIssueId };
  }

  it("introspects pg_constraint FKs, purges Company A with self-FKs and non-direct FKs, and leaves Company B untouched", async () => {
    const fkRows = extractRows(await db.execute(sql`
      SELECT count(*)::int AS cnt FROM pg_constraint c
      JOIN pg_class tgt ON tgt.oid = c.confrelid
      WHERE c.contype = 'f' AND tgt.relname = 'companies' AND c.confdeltype IN ('a', 'r')
    `));
    expect(Number(fkRows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(50);

    const a = await seedCompanyGraph("AAAA");
    const b = await seedCompanyGraph("BBBB");

    const removed = await companyService(db).remove(a.companyId);
    expect(removed?.id).toBe(a.companyId);

    const checkA = await db.select().from(companies).where(eq(companies.id, a.companyId));
    expect(checkA).toHaveLength(0);
    expect(await db.select().from(agents).where(eq(agents.companyId, a.companyId))).toHaveLength(0);
    expect(await db.select().from(issues).where(eq(issues.companyId, a.companyId))).toHaveLength(0);
    expect(await db.select().from(routines).where(eq(routines.companyId, a.companyId))).toHaveLength(0);

    const checkB = await db.select().from(companies).where(eq(companies.id, b.companyId));
    expect(checkB).toHaveLength(1);
    expect(await db.select().from(agents).where(eq(agents.companyId, b.companyId))).toHaveLength(2);
    expect(await db.select().from(issues).where(eq(issues.companyId, b.companyId))).toHaveLength(2);

    const missing = await db.transaction((tx) => purgeCompanyDbRowsInTx(tx, randomUUID()));
    expect(missing.company).toBeNull();
    expect(missing.totalDeletedRows).toBe(0);
  });
});
