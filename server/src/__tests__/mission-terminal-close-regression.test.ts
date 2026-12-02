import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issueComments, issues, missions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { missionRoutes } from "../routes/missions.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping P0-33 regression tests: ${support.reason ?? "unsupported host"}`);

type TestDb = ReturnType<typeof createDb>;
type Actor = Record<string, unknown>;

function createRouteApp(db: TestDb, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use("/api", missionRoutes(db));
  app.use("/api", issueRoutes(db, {} as any));
  app.use(errorHandler);
  return app;
}

function boardActor(companyId: string): Actor {
  return {
    type: "board",
    userId: "local-board",
    companyIds: [companyId],
    source: "local_implicit",
    isInstanceAdmin: true,
  };
}

function agentActor(companyId: string, agentId: string): Actor {
  return {
    type: "agent",
    agentId,
    companyId,
    companyIds: [companyId],
  };
}

describeDb("P0-33 terminal mission close regression", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: TestDb;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("p033-terminal-close-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seedTerminalMission(missionStatus: "completed" | "cancelled" = "completed") {
    const companyId = randomUUID();
    const missionId = randomUUID();
    const ownerAgentId = randomUUID();
    const oversightIssueId = randomUUID();
    const settledAt = new Date("2026-01-02T00:00:00.000Z");
    await db.insert(companies).values({
      id: companyId,
      name: "P0-33 Co",
      issuePrefix: `P${companyId.slice(0, 5)}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: ownerAgentId,
      companyId,
      name: "Owner",
      role: "operator",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(missions).values({
      id: missionId,
      companyId,
      ownerAgentId,
      title: "Terminal mission",
      status: missionStatus,
      startedAt: settledAt,
      completedAt: settledAt,
    });
    await db.insert(issues).values({
      id: oversightIssueId,
      companyId,
      missionId,
      title: "[OVERSIGHT] leftover",
      status: "todo",
      originKind: "mission_main_executor_oversight",
      assigneeAgentId: ownerAgentId,
    });
    return { companyId, missionId, ownerAgentId, oversightIssueId };
  }

  async function readMission(id: string) {
    return db.select().from(missions).where(eq(missions.id, id)).then((rows) => rows[0]);
  }

  async function readIssue(id: string) {
    return db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0]);
  }

  it.each(["completed", "cancelled"] as const)(
    "rejects an agent reopen of a %s mission while preserving board reopen",
    async (missionStatus) => {
      const seed = await seedTerminalMission(missionStatus);
      const agentRes = await request(createRouteApp(db, agentActor(seed.companyId, seed.ownerAgentId)))
        .patch(`/api/missions/${seed.missionId}`)
        .send({ status: "active" });

      expect(agentRes.status).toBe(409);
      expect(agentRes.body.error).toBe("mission_terminal_reopen_rejected");
      expect((await readMission(seed.missionId)).status).toBe(missionStatus);

      const boardRes = await request(createRouteApp(db, boardActor(seed.companyId)))
        .patch(`/api/missions/${seed.missionId}`)
        .send({ status: "active" });

      expect(boardRes.status, JSON.stringify(boardRes.body)).toBe(200);
      expect((await readMission(seed.missionId)).status).toBe("active");
    },
  );

  it.each(["done", "cancelled"] as const)(
    "allows a board operator pure %s close of a leftover oversight issue",
    async (closeStatus) => {
      const seed = await seedTerminalMission("completed");
      const res = await request(createRouteApp(db, boardActor(seed.companyId)))
        .patch(`/api/issues/${seed.oversightIssueId}`)
        .send({ status: closeStatus });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe(closeStatus);
      const stored = await readIssue(seed.oversightIssueId);
      expect(stored.status).toBe(closeStatus);
      expect(stored.title).toBe("[OVERSIGHT] leftover");
      if (closeStatus === "done") expect(stored.completedAt).not.toBeNull();
      if (closeStatus === "cancelled") expect(stored.cancelledAt).not.toBeNull();
    },
  );

  it.each(["todo", "in_progress", "blocked"] as const)(
    "still rejects non-terminal %s writes by board and agent actors",
    async (status) => {
      const seed = await seedTerminalMission("completed");
      for (const actor of [boardActor(seed.companyId), agentActor(seed.companyId, seed.ownerAgentId)]) {
        const res = await request(createRouteApp(db, actor))
          .patch(`/api/issues/${seed.oversightIssueId}`)
          .send({ status });

        expect(res.status).toBe(409);
        expect(res.body.error).toBe(actor.type === "agent" && status === "in_progress"
          ? "Agents must use checkout to move an issue into in_progress" : "mission_terminal_issue_write_rejected");
        expect((await readIssue(seed.oversightIssueId)).status).toBe("todo");
      }
    },
  );

  it("rejects an agent reopen of a closed issue on a completed mission", async () => {
    const seed = await seedTerminalMission("completed");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, seed.oversightIssueId));
    const res = await request(createRouteApp(db, agentActor(seed.companyId, seed.ownerAgentId)))
      .patch(`/api/issues/${seed.oversightIssueId}`)
      .send({ status: "todo" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("mission_terminal_issue_write_rejected");
    expect((await readIssue(seed.oversightIssueId)).status).toBe("done");
  });

  it("rejects a terminal close combined with another field mutation", async () => {
    const seed = await seedTerminalMission("completed");
    const res = await request(createRouteApp(db, boardActor(seed.companyId)))
      .patch(`/api/issues/${seed.oversightIssueId}`)
      .send({ status: "done", title: "edited while closing" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("mission_terminal_issue_write_rejected");
    const stored = await readIssue(seed.oversightIssueId);
    expect(stored.status).toBe("todo");
    expect(stored.title).toBe("[OVERSIGHT] leftover");
  });

  it("still allows a close with a companion comment on a non-terminal mission", async () => {
    const seed = await seedTerminalMission("completed");
    await db.update(missions).set({ status: "active", completedAt: null }).where(eq(missions.id, seed.missionId));
    const plainIssueId = randomUUID();
    await db.insert(issues).values({
      id: plainIssueId,
      companyId: seed.companyId,
      missionId: seed.missionId,
      title: "plain mission issue",
      status: "todo",
      assigneeAgentId: seed.ownerAgentId,
    });

    const res = await request(createRouteApp(db, boardActor(seed.companyId)))
      .patch(`/api/issues/${plainIssueId}`)
      .send({ status: "done", comment: "closing note" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe("done");

    const stored = await readIssue(plainIssueId);
    expect(stored.status).toBe("done");

    const comments = await db
      .select({ id: issueComments.id })
      .from(issueComments)
      .where(eq(issueComments.issueId, plainIssueId));
    expect(comments.length).toBe(1);
  });

  it.each([
    { missionStatus: "completed", closeStatus: "done" },
    { missionStatus: "completed", closeStatus: "cancelled" },
    { missionStatus: "cancelled", closeStatus: "done" },
    { missionStatus: "cancelled", closeStatus: "cancelled" },
  ] as const)(
    "allows a board operator $closeStatus close with a companion comment on a $missionStatus mission",
    async ({ missionStatus, closeStatus }) => {
      const seed = await seedTerminalMission(missionStatus);
      const res = await request(createRouteApp(db, boardActor(seed.companyId)))
        .patch(`/api/issues/${seed.oversightIssueId}`)
        .send({ status: closeStatus, comment: "closing note" });

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe(closeStatus);
      expect((await readMission(seed.missionId)).status).toBe(missionStatus);
      expect((await readIssue(seed.oversightIssueId)).status).toBe(closeStatus);

      const comments = await db
        .select({ id: issueComments.id, body: issueComments.body })
        .from(issueComments)
        .where(eq(issueComments.issueId, seed.oversightIssueId));
      expect(comments).toHaveLength(1);
      expect(comments[0]?.body).toBe("closing note");
    },
  );

  it.each(["completed", "cancelled"] as const)(
    "rejects an agent close with a companion comment on a %s mission",
    async (missionStatus) => {
      const seed = await seedTerminalMission(missionStatus);
      const res = await request(createRouteApp(db, agentActor(seed.companyId, seed.ownerAgentId)))
        .patch(`/api/issues/${seed.oversightIssueId}`)
        .send({ status: "done", comment: "agent closing note" });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe("mission_terminal_issue_write_rejected");
      expect((await readIssue(seed.oversightIssueId)).status).toBe("todo");

      const comments = await db
        .select({ id: issueComments.id })
        .from(issueComments)
        .where(eq(issueComments.issueId, seed.oversightIssueId));
      expect(comments).toHaveLength(0);
    },
  );
});
