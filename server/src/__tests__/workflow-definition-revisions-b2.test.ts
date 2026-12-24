// server/src/__tests__/workflow-definition-revisions-b2.test.ts
//
// [S7-1 stage B2] 워크플로 정의 개정 이력의 actor 전달·보관 기록 계약 테스트. 실제 임베디드
//   Postgres 위에서 workflowService.createDefinition/updateDefinition/deleteDefinition 가 받은
//   선택 actor 인자가 개정 행에 그대로 기록되는지(인자 없이 호출하면 둘 다 null), 보관이 가드가
//   이미 여는 트랜잭션 안에서 archive 행을 남기는지(이미 보관된 정의는 추가 행 없음, 행이 하나도
//   없는 정의는 baseline 을 먼저 남김, 거부된 보관은 행 없이 기존 오류 유지, 기록 실패 시 정의는
//   활성 상태로 롤백)를 검증한다. routes/QA 권한 파일/restore 는 이후 단계(B3, C1)다.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, workflowDefinitionRevisions, workflowDefinitions } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workflowService } from "../services/workflow/engine.js";
import { HttpError } from "../errors.js";
import {
  childStep,
  configureWorkflowChildFixtures,
  createCompanyFixture,
  insertDefinition,
  insertRunWithWorkflowStepRun,
} from "./helpers/workflow-child-fixtures.js";
import { insertLinkedInvocation } from "./helpers/workflow-child-invocation-fixtures.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-rev-b2-");
  db = createDb(tempDb.connectionString);
  configureWorkflowChildFixtures(db);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `Revisions B2 fixture`, issuePrefix: `B${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

function step(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `Step ${id}`, agentId: "", dependencies: [], ...extra };
}

async function revisionsFor(workflowDefinitionId: string): Promise<RevisionRow[]> {
  return db
    .select()
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
}

function byNumber(rows: RevisionRow[]): RevisionRow[] {
  return [...rows].sort((a, b) => a.number - b.number);
}

const SNAPSHOT_KEYS_SORTED = [
  "create_parent_issue_policy",
  "deadline_time",
  "description",
  "dynamic_plan_bootstrap_only",
  "execution_mode",
  "goal_id",
  "label_ids",
  "legacy_metadata",
  "max_concurrent_runs",
  "max_daily_runs",
  "mission_id",
  "name",
  "project_id",
  "run_inputs",
  "schedule",
  "source",
  "source_kind",
  "status",
  "steps_json",
  "timeout_minutes",
  "timezone",
  "trigger_labels",
];

describe("workflowService actor passthrough and archive revisions (real database)", () => {
  it("create, update and archive through workflowService each store the given actor with the right number, source and changed keys", async () => {
    const companyId = await seedCompanyId();
    const [agent] = await db.insert(agents).values({ companyId, name: "B2 actor agent" }).returning();

    const created = await workflowService.createDefinition(
      db,
      { companyId, name: "B2 service flow", description: "v1", steps: [step("s1")] },
      { actor: { userId: "user-42" } },
    );
    const createRow = (await revisionsFor(created.id)).find((row) => row.source === "create")!;
    expect(createRow).toMatchObject({
      number: 1,
      source: "create",
      actorUserId: "user-42",
      actorAgentId: null,
    });
    expect(createRow.changedKeys).toEqual(SNAPSHOT_KEYS_SORTED);

    const updated = await workflowService.updateDefinition(
      db,
      created.id,
      { name: "B2 service flow v2" },
      { actor: { agentId: agent.id } },
    );
    expect(updated?.name).toBe("B2 service flow v2");
    const updateRow = (await revisionsFor(created.id)).find((row) => row.source === "update")!;
    expect(updateRow).toMatchObject({
      number: 2,
      source: "update",
      actorAgentId: agent.id,
      actorUserId: null,
    });
    expect(updateRow.changedKeys).toEqual(["name"]);

    expect(await workflowService.deleteDefinition(db, created.id, { actor: { userId: "user-43" } })).toBe(true);
    const archiveRow = (await revisionsFor(created.id)).find((row) => row.source === "archive")!;
    expect(archiveRow).toMatchObject({
      number: 3,
      source: "archive",
      actorUserId: "user-43",
      actorAgentId: null,
    });
    expect(archiveRow.changedKeys).toEqual(["status"]);
    expect(archiveRow.snapshot.status).toBe("archived");
  });

  it("without an actor both actor columns are null for create, update and archive", async () => {
    const companyId = await seedCompanyId();
    const created = await workflowService.createDefinition(db, { companyId, name: "No actor", steps: [step("s1")] });
    await workflowService.updateDefinition(db, created.id, { name: "No actor v2" });
    expect(await workflowService.deleteDefinition(db, created.id)).toBe(true);

    const rows = byNumber(await revisionsFor(created.id));
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.source)).toEqual(["create", "update", "archive"]);
    for (const row of rows) {
      expect(row.actorAgentId).toBeNull();
      expect(row.actorUserId).toBeNull();
    }
  });

  it("archiving twice gives one archive row", async () => {
    const companyId = await seedCompanyId();
    const created = await workflowService.createDefinition(db, { companyId, name: "Archive twice", steps: [step("s1")] });

    expect(await workflowService.deleteDefinition(db, created.id, { actor: { userId: "user-1" } })).toBe(true);
    expect(await workflowService.deleteDefinition(db, created.id)).toBe(true);

    const rows = byNumber(await revisionsFor(created.id));
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.source)).toEqual(["create", "archive"]);
    expect(rows.filter((row) => row.source === "archive")).toHaveLength(1);
  });

  it("the first archive of a definition without rows stores a baseline first", async () => {
    const companyId = await seedCompanyId();
    const [legacy] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Legacy archive", stepsJson: [step("s1")], legacyMetadata: {} })
      .returning();

    expect(await workflowService.deleteDefinition(db, legacy.id, { actor: { userId: "user-7" } })).toBe(true);

    const rows = byNumber(await revisionsFor(legacy.id));
    expect(rows).toHaveLength(2);
    const [baseline, archive] = rows;
    expect(baseline).toMatchObject({
      number: 1,
      source: "baseline",
      actorUserId: null,
      actorAgentId: null,
      changedKeys: [],
    });
    expect(baseline.snapshot.status).toBe("active");
    expect(archive).toMatchObject({
      number: 2,
      source: "archive",
      actorUserId: "user-7",
    });
    expect(archive.changedKeys).toEqual(["status"]);
    expect(archive.snapshot.status).toBe("archived");
  });

  it("a refused archive leaves the definition and its rows unchanged, with today's error", async () => {
    const companyId = await createCompanyFixture("B2 refused archive");
    const childDefId = await insertDefinition({
      companyId,
      name: "b2-child",
      steps: [{ id: "a", name: "A", type: "agent", agentId: "", dependencies: [] }],
    });
    const parentDefId = await insertDefinition({ companyId, name: "b2-parent", steps: [childStep(childDefId)] });
    const { runId, stepRunId } = await insertRunWithWorkflowStepRun({ companyId, workflowId: parentDefId });
    await insertLinkedInvocation(db, {
      companyId,
      parentRunId: runId,
      parentStepRunId: stepRunId,
      childWorkflowId: childDefId,
    });

    let thrown: unknown = null;
    try {
      await workflowService.deleteDefinition(db, childDefId, { actor: { userId: "user-8" } });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(409);
    expect((thrown as Error).message).toContain("workflow_definition_has_active_child_invocations");

    const [child] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, childDefId));
    expect(child?.status).toBe("active");
    expect(await revisionsFor(childDefId)).toHaveLength(0);
    expect(await revisionsFor(parentDefId)).toHaveLength(0);
  });

  it("a failure while recording the archive leaves the definition active", async () => {
    const companyId = await seedCompanyId();
    const created = await workflowService.createDefinition(db, { companyId, name: "Failing archive", steps: [step("s1")] });

    // 존재하지 않는 agent FK → archive 개정 삽입 실패 → 보관 UPDATE 까지 함께 롤백.
    let thrown: unknown = null;
    try {
      await workflowService.deleteDefinition(db, created.id, { actor: { agentId: randomUUID() } });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { code?: string }).code).toBe("23503");

    const [still] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, created.id));
    expect(still?.status).toBe("active");
    expect(await revisionsFor(created.id)).toHaveLength(1);
  });
});
