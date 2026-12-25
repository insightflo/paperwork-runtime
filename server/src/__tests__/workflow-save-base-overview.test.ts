// server/src/__tests__/workflow-save-base-overview.test.ts
//
// [S7-1b stage B] 저장 base-revision 검사의 답변 계약 테스트. 실제 임베디드 Postgres 와 실제
//   Express 앱 위에서:
//   - 개요: 각 워크플로가 latestRevisionId 를 싣는다(리비전 없으면 null) — 추가 필드만(additive).
//   - 읽기 순서: 개정 id 를 정의보다 먼저 읽는다 — 두 읽기 사이에 쓰기가 끼어들면 그 뒤의 저장은
//     409 로 거부될 뿐(불필요한 거부), 조용한 덮어쓰기는 생기지 않는다.
//   - 회사 스코프 id 맵은 워크플로 수와 무관하게 한 번의 쿼리다.
//   - PATCH 성공 답은 같은 트랜잭션 안에서 읽은 개정 id 두 개(previous/latest)를 실어 올리고,
//     무변경 저장은 두 id 가 같다.
//   - 활동 로그의 changedFields 는 expectedLatestRevisionId 를 나열하지 않는다(문서화된 필드가
//     아니기 때문).

import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  companies,
  createDb,
  workflowDefinitionRevisions,
  workflowDefinitions,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { updateWorkflowDefinition } from "../services/workflow/workflow-store.js";
import { mapLatestRevisionIdsForCompany } from "../services/workflow/definition-revisions.js";
import { workflowService } from "../services/workflow/engine.js";
import { workflowRoutes } from "../routes/workflows.js";
import { errorHandler } from "../middleware/index.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

const UPDATE_OUTDATED_VIEW_CODE = "workflow_definition_update_outdated_view";

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-save-base-overview-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `Save base overview fixture`, issuePrefix: `O${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

function step(id: string): Record<string, unknown> {
  return { id, name: `Step ${id}`, agentId: "", dependencies: [] };
}

async function revisionsFor(workflowDefinitionId: string): Promise<RevisionRow[]> {
  const rows = await db
    .select()
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
  return rows.sort((a, b) => a.number - b.number);
}

async function updateActivityEntries(workflowDefinitionId: string) {
  return db
    .select()
    .from(activityLog)
    .where(
      and(
        eq(activityLog.entityId, workflowDefinitionId),
        eq(activityLog.action, "workflow.updated"),
      ),
    );
}

type Actor = Record<string, unknown>;

/** local_implicit board — 편집 라우트가 통과시키는 전체 제어 운영자 맥락. */
const boardActor: Actor = { type: "board", source: "local_implicit", userId: "local-board" };

function createApp(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as { actor?: unknown }).actor = actor;
    next();
  });
  app.use("/api", workflowRoutes(db));
  app.use(errorHandler);
  return app;
}

async function createWorkflowViaRoute(app: ReturnType<typeof createApp>, companyId: string, name: string): Promise<string> {
  const created = await request(app).post(`/api/companies/${companyId}/workflows`).send({ name, steps: [step("s1")] });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.id as string;
}

describe("workflow save base check answers (overview, PATCH answer, activity)", () => {
  it("the company id map reads one query for any number of workflows and keeps the highest number per definition", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const id1 = await createWorkflowViaRoute(app, companyId, "Map query one");
    await request(app).patch(`/api/workflows/${id1}`).send({ name: "Map query one v2" });
    await request(app).patch(`/api/workflows/${id1}`).send({ name: "Map query one v3" });
    const id2 = await createWorkflowViaRoute(app, companyId, "Map query two");
    // 리비전 없는 정의: 맵에 없어야 한다(호출자는 null 로 해석한다).
    const [raw] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Map query rowless" })
      .returning();

    // [B1] 워크플로 수와 무관하게 한 번의 select 다.
    const selectSpy = vi.spyOn(db, "select");
    const map = await mapLatestRevisionIdsForCompany(db, companyId);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    selectSpy.mockRestore();

    expect(map.get(id1)).toBe((await revisionsFor(id1))[2]!.id);
    expect(map.get(id2)).toBe((await revisionsFor(id2))[0]!.id);
    expect(map.get(raw.id)).toBeUndefined();
    expect(map.size).toBe(2);
  });

  it("the overview carries the right latest revision id per workflow and null without revisions", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);

    const id1 = await createWorkflowViaRoute(app, companyId, "Overview ids one");
    await request(app).patch(`/api/workflows/${id1}`).send({ name: "Overview ids one v2" });
    const id2 = await createWorkflowViaRoute(app, companyId, "Overview ids two");
    // 리비전 없는 정의: 행을 직접 넣는다.
    const [raw] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Overview ids rowless" })
      .returning();

    const overview = await request(app).get(`/api/companies/${companyId}/workflows/overview`);
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    const byId = new Map<string, Record<string, unknown>>(
      (overview.body.workflows as Record<string, unknown>[]).map((workflow) => [String(workflow.id), workflow]),
    );
    expect(byId.size).toBe(3);
    expect(byId.get(id1)?.latestRevisionId).toBe((await revisionsFor(id1))[1]!.id);
    expect(byId.get(id2)?.latestRevisionId).toBe((await revisionsFor(id2))[0]!.id);
    expect(byId.get(raw.id)?.latestRevisionId).toBeNull();
  });

  it("the ids are read before the definitions: a write between the two reads only causes a later refusal, never an unnoticed overwrite", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const workflowId = await createWorkflowViaRoute(app, companyId, "Order guard");
    const base = (await revisionsFor(workflowId))[0]!.id;

    // listDefinitions 안(= 정의를 읽는 순간)에서 남의 쓰기가 끼어든다. id 를 정의보다 먼저
    // 읽었다면 개요가 주는 id 는 쓰기 전 것이고, 그 뒤의 저장은 409 로 거부된다 — 조용한
    // 덮어쓰기가 아니라 불필요한 거부만 생긴다(계획 5번).
    const originalList = workflowService.listDefinitions.bind(workflowService);
    const listSpy = vi.spyOn(workflowService, "listDefinitions").mockImplementation(
      async (dbArg: Parameters<typeof originalList>[0], companyIdArg: Parameters<typeof originalList>[1]) => {
        await updateWorkflowDefinition(dbArg, workflowId, { name: "Order guard v2" });
        return originalList(dbArg, companyIdArg);
      },
    );

    const overview = await request(app).get(`/api/companies/${companyId}/workflows/overview`);
    expect(overview.status, JSON.stringify(overview.body)).toBe(200);
    const row = (overview.body.workflows as Record<string, unknown>[]).find((workflow) => workflow.id === workflowId);
    expect(row?.latestRevisionId).toBe(base);

    const save = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Order guard v3", expectedLatestRevisionId: row?.latestRevisionId });
    expect(save.status, JSON.stringify(save.body)).toBe(409);
    expect(save.body.details?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);
    // 거부 뒤에도 정의는 끼어든 쓰기 그대로다.
    const [definitionRow] = await db.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, workflowId));
    expect(definitionRow.name).toBe("Order guard v2");
    expect(listSpy).toHaveBeenCalled();
  });

  it("the PATCH answer carries both ids read in the same transaction; a no-change save keeps them equal", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const workflowId = await createWorkflowViaRoute(app, companyId, "Answer ids");
    const base = (await revisionsFor(workflowId))[0]!.id;

    const ok = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Answer ids v2", expectedLatestRevisionId: base });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const rows = await revisionsFor(workflowId);
    expect(ok.body.previousLatestRevisionId).toBe(base);
    expect(ok.body.latestRevisionId).toBe(rows[1]!.id);

    // 무변경 저장: 개정 행이 없으므로 두 id 는 같다(계획 4번).
    const noChange = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Answer ids v2", expectedLatestRevisionId: rows[1]!.id });
    expect(noChange.status, JSON.stringify(noChange.body)).toBe(200);
    expect(noChange.body.previousLatestRevisionId).toBe(rows[1]!.id);
    expect(noChange.body.latestRevisionId).toBe(rows[1]!.id);
    expect(await revisionsFor(workflowId)).toHaveLength(2);
  });

  it("the activity entry of the update does not list expectedLatestRevisionId among the changed fields", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const workflowId = await createWorkflowViaRoute(app, companyId, "Changed fields");
    const base = (await revisionsFor(workflowId))[0]!.id;

    const ok = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Changed fields v2", expectedLatestRevisionId: base });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    const entries = await updateActivityEntries(workflowId);
    expect(entries).toHaveLength(1);
    expect((entries[0]!.details as Record<string, unknown> | null)?.changedFields).toEqual(["name"]);
  });
});
