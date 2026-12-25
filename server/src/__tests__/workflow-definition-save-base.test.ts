// server/src/__tests__/workflow-definition-save-base.test.ts
//
// [S7-1b stage A] 워크플로 정의 저장의 base-revision 검사 계약 테스트. 실제 임베디드 Postgres 와
//   실제 Express 앱(PATCH 라우트 전체, board·agent 양 분기) 위에서:
//   - 저장 성공 응답이 같은 트랜잭션 안에서 읽은 개정 id 두 개(previous/latest)를 실어 올린다
//     (무변경 저장은 id 불변, 리비전 없는 첫 편집은 baseline 동작 유지).
//   - 같은 base 에서 두 번 저장: 두 번째는 409 + details.code 로 거부되고 행·개정·활동 로그가
//     그대로다. 두 연결(별도 풀 두 개)의 실제 동시성에서도 정확히 하나만 이긴다.
//   - 필드 생략: 오늘과 완전히 동일(거부 없음). null: 리비전 없는 정의는 통과, 남이 편집한 뒤면
//     거부. paqo 는 null→null 통과·개정 없음, quality 는 기존 409 불변 계약 그대로.
//   - 다른 정의·다른 회사의 리비전 id 는 검사를 통과할 수 없다(스코프는 잠긴 행의 회사·정의).
//   - 라우트: 최신 id 로 저장 성공, 오래된 뷰는 409 + details.code(문구 아님) + 미기록,
//     agent+steps 트랜잭션 분기도 같은 거부, 본문 null 도 같은 규칙.

import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  workflowDefinitionRevisions,
  workflowDefinitions,
} from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import {
  createWorkflowDefinition,
  updateWorkflowDefinition,
} from "../services/workflow/workflow-store.js";
import { workflowService } from "../services/workflow/engine.js";
import { workflowRoutes } from "../routes/workflows.js";
import { errorHandler } from "../middleware/index.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;
type DefinitionRow = typeof workflowDefinitions.$inferSelect;

/** [S7-1 U1 관례] 거부는 details.code 로만 기계 판별한다 — 문구가 아니라. */
const UPDATE_OUTDATED_VIEW_CODE = "workflow_definition_update_outdated_view";

let db: ReturnType<typeof createDb>;
/** 실제 동시성 검증용 두 번째 연결(별도 커넥션 풀). */
let dbOther: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-save-base-");
  db = createDb(tempDb.connectionString);
  dbOther = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  if (dbOther) await dbOther.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `Save base fixture`, issuePrefix: `S${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

async function seedAgentId(companyId: string): Promise<string> {
  const [agent] = await db.insert(agents).values({ companyId, name: "Save base agent" }).returning();
  return agent.id;
}

function step(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, name: `Step ${id}`, agentId: "", dependencies: [], ...extra };
}

async function revisionsFor(workflowDefinitionId: string): Promise<RevisionRow[]> {
  const rows = await db
    .select()
    .from(workflowDefinitionRevisions)
    .where(eq(workflowDefinitionRevisions.workflowDefinitionId, workflowDefinitionId));
  return rows.sort((a, b) => a.number - b.number);
}

async function definitionRow(workflowDefinitionId: string): Promise<DefinitionRow | undefined> {
  const [row] = await db
    .select()
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.id, workflowDefinitionId));
  return row;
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

function agentActor(companyId: string, agentId: string): Actor {
  return { type: "agent", agentId, companyId };
}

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

/** 서비스 계층 거부 계약: 409 + details.code(문구 접두 일치는 보조 확인). */
async function expectOutdatedView(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => { throw new Error("expected the update to be refused"); },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(HttpError);
  const httpError = error as HttpError;
  expect(httpError.status).toBe(409);
  expect(httpError.message).toContain(UPDATE_OUTDATED_VIEW_CODE);
  expect((httpError.details as { code?: string } | undefined)?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);
}

describe("workflow definition save base check (service, real database)", () => {
  it("a successful update reports the previous and latest revision ids read inside the same transaction; a no-change save keeps them equal", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Ids flow", steps: [step("s1")] },
      { actor: { userId: "creator-1" } },
    );
    const createRow = (await revisionsFor(created.id))[0]!;

    const updated = await updateWorkflowDefinition(
      db,
      created.id,
      { name: "Ids flow v2" },
      { actor: { userId: "editor-1" }, expectedLatestRevisionId: createRow.id },
    );
    expect(updated?.name).toBe("Ids flow v2");
    expect(updated?.previousLatestRevisionId).toBe(createRow.id);
    const updateRow = (await revisionsFor(created.id))[1]!;
    expect(updated?.latestRevisionId).toBe(updateRow.id);

    // 무변경 저장: 개정 행이 없으므로 두 id 는 그대로다(계획 4번).
    const unchanged = await updateWorkflowDefinition(
      db,
      created.id,
      { name: "Ids flow v2" },
      { actor: { userId: "editor-1" }, expectedLatestRevisionId: updateRow.id },
    );
    expect(unchanged?.previousLatestRevisionId).toBe(updateRow.id);
    expect(unchanged?.latestRevisionId).toBe(updateRow.id);
    expect(await revisionsFor(created.id)).toHaveLength(2);
  });

  it("the second of two updates from the same base is refused with 409 and the code, and the row and the revisions are unchanged", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Same base", steps: [step("s1")] },
    );
    const base = (await revisionsFor(created.id))[0]!.id;

    const first = await updateWorkflowDefinition(
      db,
      created.id,
      { name: "Same base v2" },
      { expectedLatestRevisionId: base },
    );
    expect(first?.name).toBe("Same base v2");

    const before = JSON.stringify(await definitionRow(created.id));
    const beforeRows = JSON.stringify(await revisionsFor(created.id));
    await expectOutdatedView(
      updateWorkflowDefinition(db, created.id, { name: "Same base v3" }, { expectedLatestRevisionId: base }),
    );
    expect(JSON.stringify(await definitionRow(created.id))).toBe(before);
    expect(JSON.stringify(await revisionsFor(created.id))).toBe(beforeRows);
  });

  it("null passes while the definition has no revision and is refused after someone else edited it; the first edit still stores a baseline first", async () => {
    const companyId = await seedCompanyId();
    // 리비전 행이 없는 정의: 직접 행을 넣는다(개정 기록을 거치지 않는다).
    const [raw] = await db
      .insert(workflowDefinitions)
      .values({ companyId, name: "Rowless null base" })
      .returning();

    const first = await updateWorkflowDefinition(
      db,
      raw.id,
      { name: "Rowless null base v2" },
      { expectedLatestRevisionId: null },
    );
    expect(first?.name).toBe("Rowless null base v2");
    const rows = await revisionsFor(raw.id);
    // [S7-1 stage B1] 리비전 없는 정의의 첫 유효 편집은 baseline 을 먼저 남긴다(기존 동작).
    expect(rows.map((row) => row.source)).toEqual(["baseline", "update"]);
    expect(first?.previousLatestRevisionId).toBeNull();
    expect(first?.latestRevisionId).toBe(rows[1]!.id);

    await expectOutdatedView(
      updateWorkflowDefinition(db, raw.id, { name: "Rowless null base v3" }, { expectedLatestRevisionId: null }),
    );
    expect((await definitionRow(raw.id))?.name).toBe("Rowless null base v2");
  });

  it("concurrent updates from the same base on two connections: exactly one wins, the other gets 409 with the code", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "Concurrent base", steps: [step("s1")] },
    );
    const base = (await revisionsFor(created.id))[0]!.id;

    const outcomes = await Promise.allSettled([
      updateWorkflowDefinition(
        db,
        created.id,
        { name: "Concurrent winner" },
        { actor: { userId: "concurrent-a" }, expectedLatestRevisionId: base },
      ),
      updateWorkflowDefinition(
        dbOther,
        created.id,
        { description: "loser description" },
        { actor: { userId: "concurrent-b" }, expectedLatestRevisionId: base },
      ),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]!.reason as HttpError;
    expect(reason.status).toBe(409);
    expect(reason.message).toContain(UPDATE_OUTDATED_VIEW_CODE);
    expect((reason.details as { code?: string } | undefined)?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);

    const winner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof updateWorkflowDefinition>>>).value;
    const row = await definitionRow(created.id);
    expect(row?.name).toBe(winner?.name);
    // create + 승자의 update — 패자는 아무 것도 쓰지 않았다.
    expect(await revisionsFor(created.id)).toHaveLength(2);
  }, 30_000);

  it("an expected id of another definition or another company is refused; the company and definition scope comes from the locked row", async () => {
    const companyIdA = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const defA1 = await createWorkflowDefinition(
      db,
      { companyId: companyIdA, name: "A1 foreign", steps: [step("s1")] },
    );
    const defA2 = await createWorkflowDefinition(
      db,
      { companyId: companyIdA, name: "A2 foreign", steps: [step("s1")] },
    );
    const defB = await createWorkflowDefinition(
      db,
      { companyId: companyIdB, name: "B foreign", steps: [step("s1")] },
    );
    const latestA2 = (await revisionsFor(defA2.id))[0]!.id;
    const latestB = (await revisionsFor(defB.id))[0]!.id;

    const before = JSON.stringify(await definitionRow(defA1.id));
    const beforeRows = JSON.stringify(await revisionsFor(defA1.id));
    await expectOutdatedView(
      updateWorkflowDefinition(db, defA1.id, { name: "A1 hijacked" }, { expectedLatestRevisionId: latestA2 }),
    );
    await expectOutdatedView(
      updateWorkflowDefinition(db, defA1.id, { name: "A1 hijacked" }, { expectedLatestRevisionId: latestB }),
    );
    expect(JSON.stringify(await definitionRow(defA1.id))).toBe(before);
    expect(JSON.stringify(await revisionsFor(defA1.id))).toBe(beforeRows);
  });

  it("paqo keeps the null-to-null pass with no revision rows, and a quality definition is refused as before", async () => {
    const companyId = await seedCompanyId();
    const paqo = await createWorkflowDefinition(db, {
      companyId, name: "PAQO base", steps: [step("s1")], source: "native", sourceKind: "paqo",
      definitionHash: "savebase-paqo-1",
    });
    expect(await revisionsFor(paqo.id)).toHaveLength(0);

    const paqoUpdate = await updateWorkflowDefinition(
      db,
      paqo.id,
      { name: "PAQO base v2" },
      { expectedLatestRevisionId: null },
    );
    expect(paqoUpdate?.name).toBe("PAQO base v2");
    expect(paqoUpdate?.previousLatestRevisionId).toBeNull();
    expect(paqoUpdate?.latestRevisionId).toBeNull();
    expect(await revisionsFor(paqo.id)).toHaveLength(0);

    // 리비전이 없는 정의에 null 이 아닌 기대값은 거부된다(규칙은 대칭: null 은 "리비전 없음"을 뜻한다).
    await expectOutdatedView(
      updateWorkflowDefinition(db, paqo.id, { name: "PAQO base v3" }, { expectedLatestRevisionId: randomUUID() }),
    );
    expect((await definitionRow(paqo.id))?.name).toBe("PAQO base v2");

    const quality = await createWorkflowDefinition(db, {
      companyId, name: "Quality base", steps: [step("s1")], source: "native", sourceKind: "quality",
    });
    // quality 불변 계약은 engine 게이트가 먼저 거부한다 — 기대 리비전 id 유무와 무관하게 그대로.
    await expect(
      workflowService.updateDefinition(db, quality.id, { name: "Quality base v2" }, { expectedLatestRevisionId: null }),
    ).rejects.toMatchObject({ status: 409, message: "quality_definition_immutable" });
    expect(await revisionsFor(quality.id)).toHaveLength(0);
  });

  it("without the field every caller behaves exactly as today (store, engine service)", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(
      db,
      { companyId, name: "No field", steps: [step("s1")] },
    );

    const updated = await updateWorkflowDefinition(db, created.id, { name: "No field v2" });
    expect(updated?.name).toBe("No field v2");

    const withActorOnly = await updateWorkflowDefinition(
      db,
      created.id,
      { name: "No field v3" },
      { actor: { userId: "no-field-actor" } },
    );
    expect(withActorOnly?.name).toBe("No field v3");

    const viaService = await workflowService.updateDefinition(db, created.id, { description: "desc" });
    expect(viaService?.description).toBe("desc");
    expect((await revisionsFor(created.id)).map((row) => row.source)).toEqual(["create", "update", "update", "update"]);
  });
});

describe("workflow definition save base check (PATCH route, real express app)", () => {
  it("PATCH without the field still succeeds; with the current id it succeeds; with an outdated one it is refused with 409, details.code, and nothing written", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const created = await request(app)
      .post(`/api/companies/${companyId}/workflows`)
      .send({ name: "Route base", steps: [step("s1")] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const workflowId = created.body.id as string;
    const base = (await revisionsFor(workflowId))[0]!.id;

    // 필드 없음: 오늘과 동일한 성공.
    const noField = await request(app).patch(`/api/workflows/${workflowId}`).send({ name: "Route base v2" });
    expect(noField.status, JSON.stringify(noField.body)).toBe(200);

    // 최신 id 로 저장 성공.
    const latest = (await revisionsFor(workflowId))[1]!.id;
    const ok = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Route base v3", expectedLatestRevisionId: latest });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);

    // 오래된 뷰: 409 + details.code, 행·개정·활동 로그 모두 그대로.
    const before = JSON.stringify(await definitionRow(workflowId));
    const beforeRows = JSON.stringify(await revisionsFor(workflowId));
    const outdated = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Route base v4", expectedLatestRevisionId: base });
    expect(outdated.status, JSON.stringify(outdated.body)).toBe(409);
    expect(outdated.body.error).toContain(UPDATE_OUTDATED_VIEW_CODE);
    // [계약] 거부는 details.code 로만 판별한다 — 문구가 아니라.
    expect(outdated.body.details?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);
    expect(JSON.stringify(await definitionRow(workflowId))).toBe(before);
    expect(JSON.stringify(await revisionsFor(workflowId))).toBe(beforeRows);
    // 성공한 두 번의 저장만 활동 로그에 남는다(거부는 아무것도 쓰지 않는다).
    expect(await updateActivityEntries(workflowId)).toHaveLength(2);
  });

  it("PATCH with null in the body is refused once a revision exists (the caller saw a definition with a revision)", async () => {
    const companyId = await seedCompanyId();
    const app = createApp(boardActor);
    const created = await request(app)
      .post(`/api/companies/${companyId}/workflows`)
      .send({ name: "Route null base", steps: [step("s1")] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const workflowId = created.body.id as string;

    const refused = await request(app)
      .patch(`/api/workflows/${workflowId}`)
      .send({ name: "Route null base v2", expectedLatestRevisionId: null });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);
    expect((await definitionRow(workflowId))?.name).toBe("Route null base");
  });

  it("the agent steps branch (transaction) refuses an outdated view too and succeeds with the current one", async () => {
    const companyId = await seedCompanyId();
    const agentId = await seedAgentId(companyId);
    const agentApp = createApp(agentActor(companyId, agentId));
    const created = await request(agentApp)
      .post(`/api/companies/${companyId}/workflows`)
      .send({ name: "Agent branch base", steps: [step("s1")] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const workflowId = created.body.id as string;
    const base = (await revisionsFor(workflowId))[0]!.id;

    // 다른 탭이 먼저 저장해 개정을 앞세운다.
    await request(createApp(boardActor)).patch(`/api/workflows/${workflowId}`).send({ name: "Agent branch base v2" });
    const latest = (await revisionsFor(workflowId))[1]!.id;

    const before = JSON.stringify(await definitionRow(workflowId));
    const beforeRows = JSON.stringify(await revisionsFor(workflowId));
    const outdated = await request(agentApp)
      .patch(`/api/workflows/${workflowId}`)
      .send({
        steps: [step("s1", { name: "Research v2" })],
        expectedLatestRevisionId: base,
      });
    expect(outdated.status, JSON.stringify(outdated.body)).toBe(409);
    expect(outdated.body.details?.code).toBe(UPDATE_OUTDATED_VIEW_CODE);
    expect(JSON.stringify(await definitionRow(workflowId))).toBe(before);
    expect(JSON.stringify(await revisionsFor(workflowId))).toBe(beforeRows);

    const ok = await request(agentApp)
      .patch(`/api/workflows/${workflowId}`)
      .send({
        steps: [step("s1", { name: "Research v2" })],
        expectedLatestRevisionId: latest,
      });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await revisionsFor(workflowId)).map((row) => row.source)).toEqual(["create", "update", "update"]);
    // [S7-1 stage B3] agent 분기의 개정 행위자는 agent id 다.
    expect((await revisionsFor(workflowId))[2]?.actorAgentId).toBe(agentId);
  });
});
