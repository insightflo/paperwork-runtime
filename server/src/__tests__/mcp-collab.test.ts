import { randomUUID, createHash } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, collabChannels, collabThreads, companies, companyMemberships, issues,
  personalEndpointBots, type Db,
} from "@paperwork/db";
import { mcpCollabRoutes } from "../routes/mcp-collab.js";
import { errorHandler } from "../middleware/index.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

type Actor = Request["actor"];
let db: Db;
let closeDb: () => void = () => undefined;
beforeAll(async () => {
  const terminal = await terminalDatabase();
  db = terminal.db;
  closeDb = terminal.close;
}, 60_000);
afterAll(() => closeDb());

function app(actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", mcpCollabRoutes(db));
  app.use(errorHandler);
  return app;
}
const board = { type: "board", userId: "local-board", source: "local_implicit" } as const;
const endpoint = (companyId: string) => `/api/companies/${companyId}/mcp/collab`;
function rpc(actor: Actor, companyId: string, method: string, params?: unknown) {
  return request(app(actor)).post(endpoint(companyId)).send({ jsonrpc: "2.0", id: 7, method, params });
}
function call(actor: Actor, companyId: string, name: string, args: unknown = {}) {
  return rpc(actor, companyId, "tools/call", { name, arguments: args });
}
function toolResult(res: request.Response) {
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  return JSON.parse(res.body.result.content[0].text);
}

async function seedWorld() {
  const [company] = await db.insert(companies).values({ name: `Co-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
  const [other] = await db.insert(companies).values({ name: `Other-${randomUUID()}`, issuePrefix: randomUUID() }).returning();
  const [agent] = await db.insert(agents).values({ companyId: company.id, name: "alpha", status: "running" }).returning();
  const [otherAgent] = await db.insert(agents).values({ companyId: other.id, name: "outsider", status: "running" }).returning();
  const [channel] = await db.insert(collabChannels).values({
    companyId: company.id, slug: `crew-${randomUUID()}`, name: "Crew", memberAgentIds: [agent.id], leadAgentId: agent.id,
  }).returning();
  return { company, other, agent, otherAgent, channel };
}
const agentActor = (agent: { id: string; companyId: string }): Actor => ({ type: "agent", agentId: agent.id, companyId: agent.companyId, source: "agent_key" });

describe("company-scoped MCP collab gateway", () => {
  it("initializes, lists all 9 tools, and rejects GET with Allow: POST", async () => {
    const { company } = await seedWorld();
    const init = await rpc(board, company.id, "initialize");
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({
      protocolVersion: "2025-03-26",
      serverInfo: { name: "paperwork-collab", version: "1.0.0" },
    });
    const list = await rpc(board, company.id, "tools/list");
    const names = list.body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual([
      "list_peers", "send_message", "notify_human", "check_inbox",
      "reply_message", "list_tasks", "create_task", "update_task", "search_channel_messages",
    ]);
    expect(list.body.result.tools.every((tool: { inputSchema?: unknown }) => tool.inputSchema)).toBe(true);
    const get = await request(app(board)).get(endpoint(company.id));
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe("POST");
  });

  it("rejects unauthenticated callers and query-string tokens before auth", async () => {
    const { company } = await seedWorld();
    const unauth = await rpc({ type: "none", source: "none" }, company.id, "initialize");
    expect(unauth.status).toBe(401);
    const token = await request(app(board)).post(`${endpoint(company.id)}?token=abc`)
      .send({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(token.status).toBe(400);
    expect(token.body).toEqual({ error: "query_token_forbidden" });
  });

  it("denies cross-company agent and board-user access", async () => {
    const { company, other, otherAgent } = await seedWorld();
    const agentRes = await rpc(agentActor(otherAgent), company.id, "initialize");
    expect(agentRes.status).toBe(403);
    const boardRes = await rpc({ type: "board", userId: "u1", companyIds: [other.id], source: "session" }, company.id, "initialize");
    expect(boardRes.status).toBe(403);
  });

  it("allows read-only viewer reads but denies viewer mutations", async () => {
    const { company } = await seedWorld();
    await db.insert(companyMemberships).values({
      companyId: company.id, principalType: "user", principalId: "viewer", status: "active", membershipRole: "viewer",
    });
    const viewer: Actor = { type: "board", userId: "viewer", companyIds: [company.id], source: "session" };
    const read = await call(viewer, company.id, "list_tasks");
    expect(read.status).toBe(200);
    expect(read.body.result).toBeTruthy();
    for (const [name, args] of [
      ["send_message", { channelId: randomUUID(), title: "x", body: "x" }],
      ["create_task", { title: "x" }],
    ] as const) {
      const res = await call(viewer, company.id, name, args);
      expect(res.status).toBe(403);
    }
  });

  it("rejects spoofed actor and company fields with JSON-RPC -32602", async () => {
    const { company, channel } = await seedWorld();
    for (const spoof of ["from_id", "authorId", "companyId"] as const) {
      const res = await call(board, company.id, "send_message", {
        channelId: channel.id, title: "hello", body: "hello", [spoof]: "spoofed",
      });
      expect(res.status).toBe(200);
      expect(res.body.error.code).toBe(-32602);
    }
  });

  it("enforces agent MCP policy fail-closed for denylist and mismatched allowlist", async () => {
    const { company, agent } = await seedWorld();
    const actor = agentActor(agent);
    for (const policy of [
      { mode: "denylist", servers: ["paperwork-collab"] },
      { mode: "allowlist", servers: ["other"] },
    ] as const) {
      await db.update(agents).set({ adapterConfig: { mcpAccessPolicy: policy } }).where(eq(agents.id, agent.id));
      const res = await call(actor, company.id, "list_peers");
      expect(res.body.error.code).toBe(-32003);
      expect(res.body.error.message).toContain("MCP access denied");
    }
    await db.update(agents).set({ adapterConfig: { mcpAccessPolicy: { mode: "allowlist", servers: ["paperwork-collab"] } } })
      .where(eq(agents.id, agent.id));
    const ok = await call(actor, company.id, "list_peers");
    expect(ok.body.error).toBeUndefined();
  });

  it("blocks cross-company update_task IDOR before mutating", async () => {
    const { company, other, agent } = await seedWorld();
    const [foreign] = await db.insert(issues).values({ companyId: other.id, title: "foreign", status: "todo", priority: "high" }).returning();
    const res = await call(agentActor(agent), company.id, "update_task", { taskId: foreign.id, status: "in_review" });
    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32004);
    const [after] = await db.select().from(issues).where(eq(issues.id, foreign.id));
    expect(after.status).toBe("todo");
  });

  it("maps collab channel loop-cap rejections to -32003", async () => {
    const { company, agent, channel } = await seedWorld();
    const [thread] = await db.insert(collabThreads).values({
      companyId: company.id, channelId: channel.id, title: "capped", status: "open", replyCount: 2,
    }).returning();
    const res = await call(agentActor(agent), company.id, "reply_message", {
      channelId: channel.id, threadId: thread.id, body: "loop", actionKind: "channel_reply",
    });
    expect(res.status).toBe(200);
    expect(res.body.error.code).toBe(-32003);
    expect(res.body.error.message).toContain("channel replies");
  });

  it("list_peers exposes only safe agent and endpoint fields", async () => {
    const { company, agent } = await seedWorld();
    const secret = "device-secret-token";
    await db.insert(personalEndpointBots).values({
      companyId: company.id, botName: "laptop", tokenHash: createHash("sha256").update(secret).digest("hex"),
      tokenPreview: "sha256:redacted", os: "macos", arch: "arm64", detectedClisJson: ["codex"], allowedFoldersJson: [],
    });
    const res = await call(agentActor(agent), company.id, "list_peers");
    const out = toolResult(res);
    expect(out.agents[0]).toEqual({ id: agent.id, name: "alpha", role: "general", status: "running" });
    expect(out.endpoints[0]).toMatchObject({ botName: "laptop", os: "macos", arch: "arm64", detectedClis: ["codex"] });
    expect(Object.keys(out.endpoints[0]).sort()).toEqual(["arch", "botName", "detectedClis", "deviceId", "online", "os"]);
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("tokenHash");
    expect(serialized).not.toContain("tokenPreview");
  });

  it("creates, lists, and updates tasks through the actor-locked company scope", async () => {
    const { company, agent } = await seedWorld();
    const createdRes = await call(agentActor(agent), company.id, "create_task", {
      title: "MCP task", description: "created through MCP", priority: "high", assigneeAgentId: agent.id,
    });
    const created = toolResult(createdRes);
    expect(created).toMatchObject({ title: "MCP task", priority: "high", assigneeAgentId: agent.id });
    const listed = toolResult(await call(agentActor(agent), company.id, "list_tasks", { status: "backlog", limit: 10 }));
    expect(listed.tasks.some((task: { id: string }) => task.id === created.id)).toBe(true);
    const updated = toolResult(await call(agentActor(agent), company.id, "update_task", { taskId: created.id, status: "todo" }));
    expect(updated.task.status).toBe("todo");
  });
});
