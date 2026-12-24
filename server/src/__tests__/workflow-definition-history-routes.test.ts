// server/src/__tests__/workflow-definition-history-routes.test.ts
//
// [S7-1 stage C2] 워크플로 정의 개정 이력·복원 라우트 계약 테스트. 실제 임베디드 Postgres 와
//   실제 Express 앱(workflowRoutes 안에 마운트된 history 라우터) 위에서:
//   - 목록/상세: 최신순·최대 100건·요약 필드(스냅싯 없음)·상세의 저장된(마스킹된) 스냅싯,
//     GET /workflows/:id 와 같은 404 답변(타 회사 agent·사용자, 미상 id).
//   - board 복원: steps·schedule·limits 복원, 개정 행 1건, 감사 로그 1건(번호·변경 키, 값 없음).
//   - agent 복원: QA 정책 변화가 없으면 성공, 있으면(추가·제거·변경) 403, 편집 권한 없는 board
//     사용자는 403 — 모두 아무것도 쓰지 않는다.
//   - 거부: 오래된 뷰 409, 타 회사 리비전 404, 마스킹값 무대응 422, 본문 필드 누락·과잉 400.
//     저장된 리비전의 불량 step graph / runInputs 능동 오류는 같은 편집과 같은 코드(500 아님).
//   - 무변경 복원: 200, 행도 감사 로그도 없다.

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
import { createWorkflowDefinition, updateWorkflowDefinition } from "../services/workflow/workflow-store.js";
import { normalizeWorkflowStepsForExecution } from "../services/workflow/execution-steps.js";
import { WORKFLOW_DEFINITION_REVISION_MASKED_VALUE } from "../services/workflow/definition-revisions.js";
import { workflowRoutes } from "../routes/workflows.js";
import { errorHandler } from "../middleware/index.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;
type DefinitionRow = typeof workflowDefinitions.$inferSelect;

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-hist-routes-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

async function seedCompanyId(): Promise<string> {
  const [company] = await db
    .insert(companies)
    .values({ name: `History routes fixture`, issuePrefix: `H${randomUUID().slice(0, 7)}` })
    .returning();
  return company.id;
}

async function seedAgentId(companyId: string): Promise<string> {
  const [agent] = await db.insert(agents).values({ companyId, name: "History routes agent" }).returning();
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

async function latestRevisionId(workflowDefinitionId: string): Promise<string> {
  const rows = await revisionsFor(workflowDefinitionId);
  return rows[rows.length - 1]!.id;
}

async function definitionRow(workflowDefinitionId: string): Promise<DefinitionRow | undefined> {
  const [row] = await db
    .select()
    .from(workflowDefinitions)
    .where(eq(workflowDefinitions.id, workflowDefinitionId));
  return row;
}

function serializedDefinition(row: DefinitionRow | undefined): string {
  return JSON.stringify(row);
}

async function restoreActivityEntries(workflowDefinitionId: string): Promise<ActivityRow[]> {
  return db
    .select()
    .from(activityLog)
    .where(
      and(
        eq(activityLog.entityId, workflowDefinitionId),
        eq(activityLog.action, "workflow.definition_restored"),
      ),
    );
}

type ActivityRow = typeof activityLog.$inferSelect;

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

async function createTwoRevisionDefinition(companyId: string, options: {
  first: Record<string, unknown>;
  second: Record<string, unknown>;
}) {
  const created = await createWorkflowDefinition(db, {
    companyId,
    name: "History target",
    steps: [step("s1"), step("s2", { dependencies: ["s1"] })],
    ...options.first,
  } as never, { actor: { userId: "creator-1" } });
  await updateWorkflowDefinition(db, created.id, {
    name: "History target v2",
    ...options.second,
  } as never, { actor: { userId: "editor-1" } });
  const rows = await revisionsFor(created.id);
  return { definition: created, createRow: rows[0]!, updateRow: rows[1]! };
}

function postRestore(app: ReturnType<typeof createApp>, workflowId: string, revisionId: string, body: unknown) {
  return request(app).post(`/api/workflows/${workflowId}/revisions/${revisionId}/restore`).send(body);
}

describe("workflow definition history routes (real database, real express app)", () => {
  it("lists revisions newest first with summary fields and no snapshot, capped at 100", async () => {
    const companyId = await seedCompanyId();
    const { definition, createRow, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: { description: "v1" },
      second: { description: "v2" },
    });

    const response = await request(createApp(boardActor)).get(`/api/workflows/${definition.id}/revisions`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toHaveLength(2);
    expect(response.body[0]).toMatchObject({
      id: updateRow.id,
      number: updateRow.number,
      source: "update",
      restoredFromRevisionId: null,
      changedKeys: updateRow.changedKeys,
      actorAgentId: null,
      actorUserId: "editor-1",
    });
    expect(response.body[1]).toMatchObject({
      id: createRow.id,
      number: createRow.number,
      source: "create",
      actorAgentId: null,
      actorUserId: "creator-1",
    });
    expect(typeof response.body[0].createdAt).toBe("string");
    // 목록은 스냅싯을 내보내지 않는다.
    for (const row of response.body) {
      expect(row).not.toHaveProperty("snapshot");
    }

    // 100건 상한: 99행을 더 직접 삽입해 101개 리비전을 만들고 최신 100개만 최신순으로 자른다.
    const filler = Array.from({ length: 99 }, (_unused, index) => ({
      companyId,
      workflowDefinitionId: definition.id,
      number: 3 + index,
      source: "update",
      changedKeys: [],
      snapshot: {},
      actorAgentId: null,
      actorUserId: "filler",
    }));
    await db.insert(workflowDefinitionRevisions).values(filler);
    const capped = await request(createApp(boardActor)).get(`/api/workflows/${definition.id}/revisions`);
    expect(capped.status).toBe(200);
    expect(capped.body).toHaveLength(100);
    expect(capped.body[0].number).toBe(101);
    expect(capped.body[99].number).toBe(2);
    expect(capped.body.map((row: { number: number }) => row.number)).toEqual(
      Array.from({ length: 100 }, (_unused, index) => 101 - index),
    );
  });

  it("detail returns the stored masked snapshot; unknown and foreign revisions are 404", async () => {
    const companyId = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const secret = "detail-secret-value";
    const created = await createWorkflowDefinition(db, {
      companyId,
      name: "Detail target",
      steps: [step("s1", { toolArgs: { token: secret } })],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "VAR_D", type: "string", value: secret, secret: true }],
      },
    } as never);
    const createRow = (await revisionsFor(created.id))[0]!;
    const foreign = await createWorkflowDefinition(db, { companyId: companyIdB, name: "Foreign", steps: [step("s1")] });
    const foreignRow = (await revisionsFor(foreign.id))[0]!;

    const detail = await request(createApp(boardActor)).get(
      `/api/workflows/${created.id}/revisions/${createRow.id}`,
    );
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body).toMatchObject({
      id: createRow.id,
      number: createRow.number,
      source: "create",
      restoredFromRevisionId: null,
      changedKeys: createRow.changedKeys,
      actorAgentId: null,
      actorUserId: null,
    });
    // 상세는 저장된(마스킹된) 스냅싯을 그대로 내보낸다 — 비밀값은 없다.
    expect(detail.body.snapshot).toEqual(createRow.snapshot);
    expect(JSON.stringify(detail.body)).not.toContain(secret);
    expect(JSON.stringify(detail.body)).toContain(WORKFLOW_DEFINITION_REVISION_MASKED_VALUE);

    const unknown = await request(createApp(boardActor)).get(
      `/api/workflows/${created.id}/revisions/${randomUUID()}`,
    );
    expect(unknown.status).toBe(404);

    const foreignRevision = await request(createApp(boardActor)).get(
      `/api/workflows/${created.id}/revisions/${foreignRow.id}`,
    );
    expect(foreignRevision.status).toBe(404);
  });

  it("list and detail refuse another company's agent and user as GET /workflows/:id does", async () => {
    const companyId = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const agentB = await seedAgentId(companyIdB);
    const created = await createWorkflowDefinition(db, { companyId, name: "Access target", steps: [step("s1")] });
    const foreignAgent = { type: "agent", agentId: agentB, companyId: companyIdB };
    const foreignBoard = { type: "board", source: "authenticated", userId: "foreign-user", companyIds: [companyIdB] };

    for (const actor of [foreignAgent, foreignBoard]) {
      const app = createApp(actor);
      const baseline = await request(app).get(`/api/workflows/${created.id}`);
      const list = await request(app).get(`/api/workflows/${created.id}/revisions`);
      const detail = await request(app).get(`/api/workflows/${created.id}/revisions/${randomUUID()}`);
      expect(list.status).toBe(baseline.status);
      expect(detail.status).toBe(baseline.status);
      expect(baseline.status).toBe(404);
      expect(list.body.error).toBe("Workflow definition not found");
    }

    const unknownWorkflow = await request(createApp(boardActor)).get(`/api/workflows/${randomUUID()}/revisions`);
    expect(unknownWorkflow.status).toBe(404);
    expect(unknownWorkflow.body.error).toBe("Workflow definition not found");
  });

  it("board restores steps, schedule and limits with one revision row and one activity entry", async () => {
    const companyId = await seedCompanyId();
    const firstSteps = [step("s1"), step("s2", { dependencies: ["s1"] })];
    const { definition, createRow, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: {
        description: "first state",
        schedule: "0 9 * * *",
        timezone: "Asia/Seoul",
        timeoutMinutes: 15,
        maxDailyRuns: 3,
        maxConcurrentRuns: 2,
        steps: firstSteps,
      },
      second: {
        description: "second state",
        schedule: "0 22 * * 1",
        timezone: "UTC",
        timeoutMinutes: 90,
        maxDailyRuns: 11,
        maxConcurrentRuns: 5,
        steps: [step("s1"), step("s2b"), step("s3", { dependencies: ["s1"] })],
      },
    });

    const response = await postRestore(createApp(boardActor), definition.id, createRow.id, {
      expectedLatestRevisionId: updateRow.id,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.name).toBe("History target");
    expect(response.body.description).toBe("first state");
    expect(response.body.schedule).toBe("0 9 * * *");
    expect(response.body.timezone).toBe("Asia/Seoul");
    expect(response.body.timeoutMinutes).toBe(15);
    expect(response.body.maxDailyRuns).toBe(3);
    expect(response.body.maxConcurrentRuns).toBe(2);
    // 응답의 steps 는 모든 정의 읽기(GET 포함)와 같은 실행 정규화(mapWorkflowDefinition →
    // normalizeWorkflowStepsForExecution)를 거친다. 원본 무결 보존 계약은 아래 DB 단계(stepsJson)에서
    // 정확히 검사한다.
    expect(response.body.steps).toEqual(normalizeWorkflowStepsForExecution(createRow.snapshot.steps_json));
    // 복원은 항상 steps 를 쓰므로 편집 라우트와 같은 모양으로 warnings 가 붙는다.
    expect(Array.isArray(response.body.warnings)).toBe(true);

    // 상태도 되돌아왔다.
    const restoredRow = await definitionRow(definition.id);
    expect(restoredRow?.schedule).toBe("0 9 * * *");
    expect(restoredRow?.timeoutMinutes).toBe(15);
    expect(restoredRow?.stepsJson).toEqual(createRow.snapshot.steps_json);

    // 개정 행은 정확히 하나.
    const rows = await revisionsFor(definition.id);
    expect(rows).toHaveLength(3);
    const restoreRow = rows.find((row) => row.source === "restore")!;
    expect(restoreRow.number).toBe(3);
    expect(restoreRow.restoredFromRevisionId).toBe(createRow.id);
    expect(restoreRow.actorUserId).toBe("local-board");
    expect(restoreRow.actorAgentId).toBeNull();

    // 감사 로그도 정확히 한 건: 리비전 번호와 변경 키만, 값은 없다.
    const entries = await restoreActivityEntries(definition.id);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.companyId).toBe(companyId);
    expect(entry.entityId).toBe(definition.id);
    expect(entry.actorType).toBe("user");
    expect(entry.actorId).toBe("local-board");
    expect(entry.details.revisionNumber).toBe(3);
    expect(entry.details.restoredFromRevisionNumber).toBe(createRow.number);
    expect(entry.details.changedKeys).toEqual(restoreRow.changedKeys);
    expect(JSON.stringify(entry.details)).not.toContain("first state");
    expect(JSON.stringify(entry.details)).not.toContain("0 9 * * *");
  });

  it("an agent restores when no QA policy changes; one row and one agent activity entry", async () => {
    const companyId = await seedCompanyId();
    const agentId = await seedAgentId(companyId);
    const { definition, createRow, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: { description: "agent v1" },
      second: { description: "agent v2" },
    });

    const response = await postRestore(createApp(agentActor(companyId, agentId)), definition.id, createRow.id, {
      expectedLatestRevisionId: updateRow.id,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.description).toBe("agent v1");

    const rows = await revisionsFor(definition.id);
    expect(rows).toHaveLength(3);
    const restoreRow = rows.find((row) => row.source === "restore")!;
    expect(restoreRow.actorAgentId).toBe(agentId);
    expect(restoreRow.actorUserId).toBeNull();

    const entries = await restoreActivityEntries(definition.id);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.actorType).toBe("agent");
    expect(entries[0]!.agentId).toBe(agentId);
  });

  it("an agent gets 403 and nothing written when the restore would add, remove or change a QA policy", async () => {
    const companyId = await seedCompanyId();
    const agentId = await seedAgentId(companyId);
    const qaStep = (id: string, qaConfig: unknown) => step(id, { qaConfig });

    const cases: Array<{ title: string; firstSteps: unknown[]; secondSteps: unknown[] }> = [
      { title: "add", firstSteps: [qaStep("s1", { rules: {} })], secondSteps: [step("s1")] },
      { title: "remove", firstSteps: [step("s1")], secondSteps: [qaStep("s1", { rules: {} })] },
      {
        title: "change",
        firstSteps: [qaStep("s1", { rules: {} })],
        secondSteps: [qaStep("s1", { rules: { provenance: {} } })],
      },
    ];

    for (const testCase of cases) {
      const created = await createWorkflowDefinition(db, {
        companyId,
        name: `Policy ${testCase.title}`,
        steps: testCase.firstSteps as never,
      });
      await updateWorkflowDefinition(db, created.id, { steps: testCase.secondSteps as never });
      const rows = await revisionsFor(created.id);
      const before = serializedDefinition(await definitionRow(created.id));
      const beforeRows = JSON.stringify(rows);
      const app = createApp(agentActor(companyId, agentId));

      const response = await postRestore(app, created.id, rows[0]!.id, {
        expectedLatestRevisionId: rows[1]!.id,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect(response.body.error).toBe("Board access required");

      expect(serializedDefinition(await definitionRow(created.id))).toBe(before);
      expect(JSON.stringify(await revisionsFor(created.id))).toBe(beforeRows);
      expect(await restoreActivityEntries(created.id)).toHaveLength(0);
    }
  });

  it("a board user without edit rights gets 403 and nothing written", async () => {
    const companyId = await seedCompanyId();
    const { definition, createRow, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: { description: "viewer v1" },
      second: { description: "viewer v2" },
    });
    const viewer = { type: "board", source: "authenticated", userId: "no-membership-user", companyIds: [companyId] };
    const before = serializedDefinition(await definitionRow(definition.id));
    const beforeRows = JSON.stringify(await revisionsFor(definition.id));

    const response = await postRestore(createApp(viewer), definition.id, createRow.id, {
      expectedLatestRevisionId: updateRow.id,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(403);

    expect(serializedDefinition(await definitionRow(definition.id))).toBe(before);
    expect(JSON.stringify(await revisionsFor(definition.id))).toBe(beforeRows);
    expect(await restoreActivityEntries(definition.id)).toHaveLength(0);
  });

  it("refuses an outdated view with 409, a foreign revision with 404, a missing masked value with 422, and bad body fields with 400 — nothing written", async () => {
    const companyId = await seedCompanyId();
    const companyIdB = await seedCompanyId();
    const { definition, createRow, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: { description: "refuse v1" },
      second: { description: "refuse v2" },
    });
    const foreign = await createWorkflowDefinition(db, { companyId: companyIdB, name: "Foreign refuse", steps: [step("s1")] });
    const foreignRow = (await revisionsFor(foreign.id))[0]!;
    const app = createApp(boardActor);

    // 오래된 뷰: 호출자가 본 최신이 지금 최고가 아니다.
    const before = serializedDefinition(await definitionRow(definition.id));
    const beforeRows = JSON.stringify(await revisionsFor(definition.id));
    const outdated = await postRestore(app, definition.id, createRow.id, {
      expectedLatestRevisionId: createRow.id,
    });
    expect(outdated.status, JSON.stringify(outdated.body)).toBe(409);
    expect(outdated.body.error).toContain("workflow_definition_restore_outdated_view");

    // 타 회사 리비전: 서비스의 404 가 그대로 흐른다.
    const foreignRevision = await postRestore(app, definition.id, foreignRow.id, {
      expectedLatestRevisionId: updateRow.id,
    });
    expect(foreignRevision.status).toBe(404);
    expect(foreignRevision.body.error).toBe("workflow_definition_restore_target_not_found");

    // 마스킹값 무대응: 422, 오류는 필드만 이름지운다.
    const gone = "refuse-gone-secret";
    const masked = await createWorkflowDefinition(db, {
      companyId,
      name: "Masked refuse",
      steps: [step("s1")],
      legacyMetadata: {
        graphFlowEnvVariables: [{ name: "REFUSE_GONE", type: "string", value: gone, secret: true }],
      },
    } as never);
    const maskedCreate = (await revisionsFor(masked.id))[0]!;
    await updateWorkflowDefinition(db, masked.id, { legacyMetadata: {} });
    const maskedUpdate = (await revisionsFor(masked.id))[1]!;
    const maskedBefore = serializedDefinition(await definitionRow(masked.id));
    const maskedResponse = await postRestore(app, masked.id, maskedCreate.id, {
      expectedLatestRevisionId: maskedUpdate.id,
    });
    expect(maskedResponse.status, JSON.stringify(maskedResponse.body)).toBe(422);
    expect(maskedResponse.body.error).toBe("workflow_definition_restore_masked_value_missing");
    expect(JSON.stringify(maskedResponse.body)).not.toContain(gone);
    expect(serializedDefinition(await definitionRow(masked.id))).toBe(maskedBefore);

    // 본문 계약: 누락·과잉 필드는 400 (strict 스키마).
    const missing = await postRestore(app, definition.id, createRow.id, {});
    expect(missing.status, JSON.stringify(missing.body)).toBe(400);
    expect(missing.body.error).toBe("Validation error");
    const extra = await postRestore(app, definition.id, createRow.id, {
      expectedLatestRevisionId: updateRow.id,
      extraField: true,
    });
    expect(extra.status, JSON.stringify(extra.body)).toBe(400);
    const notUuid = await postRestore(app, definition.id, createRow.id, {
      expectedLatestRevisionId: "not-a-uuid",
    });
    expect(notUuid.status).toBe(400);

    expect(serializedDefinition(await definitionRow(definition.id))).toBe(before);
    expect(JSON.stringify(await revisionsFor(definition.id))).toBe(beforeRows);
    expect(await restoreActivityEntries(definition.id)).toHaveLength(0);
  });

  it("stored revisions with a bad step graph or bad run inputs give the same codes as the same edit, never 500", async () => {
    const companyId = await seedCompanyId();
    const created = await createWorkflowDefinition(db, { companyId, name: "Engine error parity", steps: [step("s1")] });
    const app = createApp(boardActor);
    const badSteps = [step("s1", { dependencies: ["missing-step"] })];
    const badRunInputs = [{ key: "videoId", type: "text", deriveFrom: { input: "url", extract: "youtubeVideoId" } }];

    // 같은 편집(PATCH)이 주는 코드를 먼저 기록한다.
    const badStepsEdit = await request(app).patch(`/api/workflows/${created.id}`).send({ steps: badSteps });
    expect(badStepsEdit.status, JSON.stringify(badStepsEdit.body)).not.toBe(500);
    const badRunInputsEdit = await request(app).patch(`/api/workflows/${created.id}`).send({ runInputs: badRunInputs });
    expect(badRunInputsEdit.status, JSON.stringify(badRunInputsEdit.body)).not.toBe(500);

    const insertRevision = async (snapshot: Record<string, unknown>) => {
      const [row] = await db
        .insert(workflowDefinitionRevisions)
        .values({
          companyId,
          workflowDefinitionId: created.id,
          number: (await revisionsFor(created.id)).length + 1,
          source: "update",
          changedKeys: [],
          snapshot,
        })
        .returning();
      return row;
    };

    // 불량 step graph 리비전을 저장해 복원 — 편집과 같은 코드가 나와야 한다.
    const badGraphRevision = await insertRevision({
      name: "Engine error parity",
      status: "active",
      steps_json: badSteps,
      legacy_metadata: {},
    });
    const beforeRows = JSON.stringify(await revisionsFor(created.id));
    const badGraphRestore = await postRestore(app, created.id, badGraphRevision.id, {
      expectedLatestRevisionId: badGraphRevision.id,
    });
    expect(badGraphRestore.status, JSON.stringify(badGraphRestore.body)).toBe(badStepsEdit.status);
    expect(badGraphRestore.status).not.toBe(500);

    // 불량 runInputs 리비전을 저장해 복원 — 역시 편집과 같은 코드.
    const badRunInputsRevision = await insertRevision({
      name: "Engine error parity",
      status: "active",
      steps_json: null,
      run_inputs: badRunInputs,
      legacy_metadata: {},
    });
    const badRunInputsRestore = await postRestore(app, created.id, badRunInputsRevision.id, {
      expectedLatestRevisionId: badRunInputsRevision.id,
    });
    expect(badRunInputsRestore.status, JSON.stringify(badRunInputsRestore.body)).toBe(badRunInputsEdit.status);
    expect(badRunInputsRestore.status).not.toBe(500);

    // 거부는 아무것도 쓰지 않는다 — beforeRows 촬영 뒤 남은 쓰기는 badRunInputs 직접 삽입 하나뿐이다.
    expect((await revisionsFor(created.id)).length).toBe(JSON.parse(beforeRows).length + 1);
    expect(await restoreActivityEntries(created.id)).toHaveLength(0);
    // 정의 본체도 그대로다 — 생성 시점 저장(auto-split 마커 포함) 그대로다.
    const createRow = (await revisionsFor(created.id)).find((row) => row.number === 1)!;
    expect((await definitionRow(created.id))?.stepsJson).toEqual(createRow.snapshot.steps_json);
  });

  it("a restore that changes nothing answers 200 with no row and no activity entry", async () => {
    const companyId = await seedCompanyId();
    const { definition, updateRow } = await createTwoRevisionDefinition(companyId, {
      first: { description: "noop v1" },
      second: { description: "noop v2" },
    });

    const response = await postRestore(createApp(boardActor), definition.id, updateRow.id, {
      expectedLatestRevisionId: updateRow.id,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.description).toBe("noop v2");
    expect(Array.isArray(response.body.warnings)).toBe(true);

    expect(await revisionsFor(definition.id)).toHaveLength(2);
    expect(await restoreActivityEntries(definition.id)).toHaveLength(0);
  });
});
