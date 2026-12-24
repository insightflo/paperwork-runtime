// server/src/__tests__/workflow-definition-revision-actors-b3.test.ts
//
// [S7-1 stage B3] 정의 개정의 행위자(actor)가 HTTP 라우트를 거쳐 바르게 기록되는지 검증한다.
//   실제 임베디드 Postgres 위에서 workflowRoutes 를 supertest 로 호출한다: board 사용자(세션
//   인스턴스 관리자)와 local implicit board, 그리고 agent 각각이 create/평문 update/steps update
//   (트랜잭션 분기)/보관을 수행할 때 개정 행의 actor_user_id/actor_agent_id 가 인증된 행위자만
//   담는지. 본문 actor/actorAgentId 스푸핑은 아무 효과가 없어야 하고(생성/수정은 strict 스키마로
//   400, 보관은 본문을 읽지 않으므로 인증 행위자 기록), agent 의 QA 정책 변경은 여전히 403 이며
//   개정도 남지 않는다. QA cap acceptance 롤아웃 라우트는 변경된 각 정의의 개정에 행위자를
//   기록해야 한다. 권한 검사·상태 코드·응답 몸통은 이 단계에서 바꾸지 않는다(B3 범위 밖).

import express from "express";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, workflowDefinitionRevisions } from "@paperwork/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { workflowRoutes } from "../routes/workflows.js";
import { errorHandler } from "../middleware/index.js";

type RevisionRow = typeof workflowDefinitionRevisions.$inferSelect;

let db: ReturnType<typeof createDb>;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
let companyId: string;
let agentId: string;

/** 세션 인스턴스 관리자 board 행위자 — getActorInfo 는 actorId 로 이 사용자 id 를 준다. */
const BOARD_USER_ID = "b3-board-user";
const SPOOFED_USER_ID = "b3-spoofed-user";
const SPOOFED_AGENT_ID = randomUUID();

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("wf-def-rev-b3-");
  db = createDb(tempDb.connectionString);
  const [company] = await db
    .insert(companies)
    .values({ name: `Revisions B3 route fixture`, issuePrefix: `R${randomUUID().slice(0, 7)}` })
    .returning();
  companyId = company.id;
  const [agent] = await db
    .insert(agents)
    .values({ companyId, name: "B3 route agent", role: "engineer", adapterType: "process", adapterConfig: {} })
    .returning();
  agentId = agent.id;
}, 60_000);

afterAll(async () => {
  if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
  await tempDb?.cleanup();
});

function boardActor() {
  return { type: "board" as const, userId: BOARD_USER_ID, companyIds: [companyId], source: "session" as const, isInstanceAdmin: true };
}

/** local_trusted 배포의 암시 board — auth 미들웨어는 userId "local-board" 를 준다. */
function localBoardActor() {
  return { type: "board" as const, userId: "local-board", isInstanceAdmin: true, source: "local_implicit" as const };
}

function agentActor() {
  return { type: "agent" as const, agentId, companyId, runId: null };
}

function appFor(actor: Record<string, unknown>) {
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

function plainSteps(): Record<string, unknown>[] {
  return [{ id: "s1", name: "Research", agentId: "", dependencies: [] }];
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

async function createWorkflow(actor: Record<string, unknown>, name: string, steps: Record<string, unknown>[] = plainSteps()) {
  const response = await request(appFor(actor)).post(`/api/companies/${companyId}/workflows`).send({ name, steps });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.id as string;
}

describe("workflow definition revision actors through the HTTP routes (real database)", () => {
  it("board create, plain update and archive each store the board user id and no agent id", async () => {
    const id = await createWorkflow(boardActor(), "Board actor flow");

    const updated = await request(appFor(boardActor())).patch(`/api/workflows/${id}`).send({ name: "Board actor flow v2" });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);

    const archived = await request(appFor(boardActor())).delete(`/api/workflows/${id}`);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const rows = byNumber(await revisionsFor(id));
    expect(rows.map((row) => row.source)).toEqual(["create", "update", "archive"]);
    for (const row of rows) {
      expect(row.actorUserId).toBe(BOARD_USER_ID);
      expect(row.actorAgentId).toBeNull();
    }
  });

  it("a local implicit board actor stores local-board, the same id the activity log stores", async () => {
    const id = await createWorkflow(localBoardActor(), "Local board actor flow");

    const rows = byNumber(await revisionsFor(id));
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe("create");
    expect(rows[0].actorUserId).toBe("local-board");
    expect(rows[0].actorAgentId).toBeNull();
  });

  it("agent create, plain update, steps update (transaction branch) and archive each store the agent id and no user id", async () => {
    const id = await createWorkflow(agentActor(), "Agent actor flow");

    const renamed = await request(appFor(agentActor())).patch(`/api/workflows/${id}`).send({ name: "Agent actor flow v2" });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);

    const stepsUpdated = await request(appFor(agentActor()))
      .patch(`/api/workflows/${id}`)
      .send({ steps: [{ id: "s1", name: "Research v2", agentId: "", dependencies: [] }] });
    expect(stepsUpdated.status, JSON.stringify(stepsUpdated.body)).toBe(200);

    const archived = await request(appFor(agentActor())).delete(`/api/workflows/${id}`);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);

    const rows = byNumber(await revisionsFor(id));
    expect(rows.map((row) => row.source)).toEqual(["create", "update", "update", "archive"]);
    for (const row of rows) {
      expect(row.actorAgentId).toBe(agentId);
      expect(row.actorUserId).toBeNull();
    }
  });

  it("agent QA policy change is still 403 and stores no revision", async () => {
    const id = await createWorkflow(boardActor(), "QA policy flow", [
      { id: "s1", name: "Action", agentId, dependencies: [], qaConfig: { rules: { "tag-count": { params: { min: 2 } } } } },
    ]);
    expect(await revisionsFor(id)).toHaveLength(1);

    const denied = await request(appFor(agentActor()))
      .patch(`/api/workflows/${id}`)
      .send({ steps: [{ id: "s1", name: "Action", agentId, dependencies: [] }] });
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(await revisionsFor(id)).toHaveLength(1);
  });

  it("body actor/actorAgentId fields have no effect on the stored revision actor", async () => {
    const spoofed = { actor: { userId: SPOOFED_USER_ID }, actorAgentId: SPOOFED_AGENT_ID };

    const createDenied = await request(appFor(agentActor()))
      .post(`/api/companies/${companyId}/workflows`)
      .send({ name: "Spoofed create flow", steps: plainSteps(), ...spoofed });
    expect(createDenied.status, JSON.stringify(createDenied.body)).toBe(400);

    const id = await createWorkflow(agentActor(), "Spoof target flow");
    const patchDenied = await request(appFor(agentActor()))
      .patch(`/api/workflows/${id}`)
      .send({ name: "Spoofed rename", ...spoofed });
    expect(patchDenied.status, JSON.stringify(patchDenied.body)).toBe(400);

    // DELETE 경로는 본문 검증이 없고 본문을 읽지도 않는다 — 스푸핑된 필드는 무시된다.
    // 대상 정의는 agent 가 만들었다: create 개정은 agent 행위자를 유지하고, board 의
    // 보관 개정만 board 행위자를 가져야 한다(스푸핑된 값은 어디에도 없다).
    const archived = await request(appFor(boardActor())).delete(`/api/workflows/${id}`).send(spoofed);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    const rows = byNumber(await revisionsFor(id));
    expect(rows.map((row) => row.source)).toEqual(["create", "archive"]);
    expect(rows[0].actorAgentId).toBe(agentId);
    expect(rows[1].actorUserId).toBe(BOARD_USER_ID);
    expect(rows[1].actorAgentId).toBeNull();

    const companyRevisions = await db
      .select()
      .from(workflowDefinitionRevisions)
      .where(eq(workflowDefinitionRevisions.companyId, companyId));
    expect(companyRevisions.length).toBeGreaterThan(0);
    for (const row of companyRevisions) {
      expect(row.actorUserId).not.toBe(SPOOFED_USER_ID);
      expect(row.actorAgentId).not.toBe(SPOOFED_AGENT_ID);
    }
  });

  it("QA cap acceptance rollout stores the board actor for each definition it changed", async () => {
    const qaSteps = () => [
      { id: "producer", name: "Build", agentId: "", dependencies: [] },
      { id: "qa", name: "Review", qaType: "semantic", agentId: "", dependencies: ["producer"] },
    ];
    const first = await createWorkflow(boardActor(), "Rollout flow 1", qaSteps());
    const second = await createWorkflow(boardActor(), "Rollout flow 2", qaSteps());

    const enabled = await request(appFor(boardActor()))
      .post(`/api/companies/${companyId}/workflows/qa-cap-acceptance/enable`)
      .send({});
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    expect(enabled.body.updatedWorkflows).toBe(2);

    for (const id of [first, second]) {
      const rows = byNumber(await revisionsFor(id));
      expect(rows.map((row) => row.source)).toEqual(["create", "update"]);
      expect(rows[1].actorUserId).toBe(BOARD_USER_ID);
      expect(rows[1].actorAgentId).toBeNull();
    }
  });
});
