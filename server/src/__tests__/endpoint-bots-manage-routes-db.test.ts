import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { companies, companyMemberships, createDb } from "@paperwork/db";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { errorHandler } from "../middleware/error-handler.js";
import { globalBotTerminalWsRegistry } from "../realtime/bot-terminal-ws.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const board: Request["actor"] = { type: "board", source: "local_implicit" };
const folders = [{ path: "/work", mode: "rw" }, { path: "/work/private", mode: "ro" }];
const pairBody = { os: "linux", arch: "arm64", detectedClis: ["codex"] };
const manage = (companyId: string, deviceId: string) => `/api/companies/${companyId}/endpoints/${deviceId}`;
let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let prefix = 0;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("endpoint-manage-db-");
  db = createDb(temp.connectionString);
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); globalBotTerminalWsRegistry.clear(); });
afterAll(async () => { await db?.$client.end({ timeout: 5 }); await temp?.cleanup(); });

function client(actor: Request["actor"] = board, store?: Parameters<typeof endpointBotRoutes>[0],
  database: ReturnType<typeof createDb> = db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", endpointBotRoutes(store, undefined, database));
  app.use(errorHandler);
  return request(app);
}
async function seedCompany(members: Array<[string, string]> = []) {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: "Endpoint Manage", issuePrefix: `EM${prefix++}` });
  if (members.length) await db.insert(companyMemberships).values(members.map(([principalId, membershipRole]) => ({
    companyId, principalType: "user", principalId, status: "active", membershipRole,
  })));
  return companyId;
}
async function pair(companyId: string) {
  const base = `/api/companies/${companyId}/endpoints`;
  const issued = await client().post(`${base}/pairing-codes`).send({ botName: "Desktop", requestedFolders: folders });
  expect(issued.status).toBe(201);
  const paired = await client({ type: "none" }).post("/api/endpoints/pair").send({ code: issued.body.code, ...pairBody });
  expect(paired.status).toBe(201);
  return paired.body as { companyId: string; deviceId: string; botName: string; deviceToken: string };
}
function device(paired: Awaited<ReturnType<typeof pair>>, companyId: string, token = paired.deviceToken) {
  const api = client({ type: "none" });
  return { post: (path: string) => api.post(`/api/endpoints/${paired.deviceId}${path}`)
    .set("Authorization", `Bearer ${token}`).set("x-company-id", companyId) };
}
async function activityRows(companyId: string, action: string) {
  return db.execute(sql`SELECT action, entity_type AS "entityType", entity_id AS "entityId", details
    FROM activity_log WHERE company_id = ${companyId} AND action = ${action} ORDER BY created_at, id`);
}

describe("endpoint bot manage routes (DB)", () => {
  it("revokes endpoints, rejects device credentials, closes sockets with 4003, and writes audit rows", async () => {
    const companyId = await seedCompany(), paired = await pair(companyId);
    const close = vi.fn(), socket = { readyState: 1, close, terminate: vi.fn(), ping: vi.fn(), send: vi.fn(), on: vi.fn() } as never;
    const unregister = globalBotTerminalWsRegistry.registerEndpoint(companyId, paired.deviceId, socket);
    const spy = vi.spyOn(globalBotTerminalWsRegistry, "revokeEndpointSocket");
    const revoked = await client().delete(manage(companyId, paired.deviceId));
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ revoked: true, deviceId: paired.deviceId });
    expect(spy).toHaveBeenCalledWith(companyId, paired.deviceId, "endpoint_revoked");
    expect(close).toHaveBeenCalledWith(4003, "endpoint_revoked");
    expect((await device(paired, companyId).post("/tasks/poll").send()).status).toBe(401);
    expect((await device(paired, companyId).post("/heartbeat").send({ detectedClis: [], pendingOutboxCount: 0 })).status).toBe(401);
    expect((await client().delete(manage(companyId, paired.deviceId))).status).toBe(404);
    const rows = await activityRows(companyId, "endpoint_bot.revoked");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "endpoint_bot.revoked", entityType: "personal_endpoint_bot",
      entityId: paired.deviceId, details: { revoked: true } });
    unregister();
  });

  it("updates folder policy without secrets, rejects unsafe paths, logs audits, and hides missing devices", async () => {
    const companyId = await seedCompany(), paired = await pair(companyId), url = manage(companyId, paired.deviceId);
    const relative = await client().patch(`${url}/folders`).send({ allowedFolders: [{ path: "work/private", mode: "rw" }] });
    const traversal = await client().patch(`${url}/folders`).send({ allowedFolders: [{ path: "/work/../secret", mode: "rw" }] });
    expect([relative.status, traversal.status]).toEqual([400, 400]);
    const nextFolders = [{ path: "/work/updated", mode: "rw" }, { path: "/work/public", mode: "ro" }];
    const updated = await client().patch(`${url}/folders`).send({ allowedFolders: nextFolders });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ companyId, deviceId: paired.deviceId, allowedFolders: nextFolders });
    for (const field of ["tokenHash", "tokenPreview", "deviceToken", "lastSeenMs"]) {
      expect(updated.body).not.toHaveProperty(field);
    }
    const [stored] = await db.execute(sql`SELECT allowed_folders_json AS folders FROM personal_endpoint_bots
      WHERE company_id = ${companyId} AND device_id = ${paired.deviceId}`);
    expect(stored.folders).toEqual(nextFolders);
    const rows = await activityRows(companyId, "endpoint_bot.folders_updated");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "endpoint_bot.folders_updated", entityId: paired.deviceId });
    expect(rows[0].details).toMatchObject({ allowedFolders: nextFolders });
    expect((await client().patch(`${manage(companyId, randomUUID())}/folders`).send({ allowedFolders: nextFolders })).status).toBe(404);
    await client().delete(url).expect(200);
    expect((await client().patch(`${url}/folders`).send({ allowedFolders: nextFolders })).status).toBe(404);
  });

  it("reads durable task audit through fresh routers and stores only redacted secrets", async () => {
    const companyId = await seedCompany(), paired = await pair(companyId);
    const queued = await client().post(`${manage(companyId, paired.deviceId)}/tasks`)
      .send({ kind: "read_file", targetPath: "/work/a.txt" });
    expect(queued.status).toBe(201);
    await device(paired, companyId).post(`/tasks/${queued.body.taskId}/ack`)
      .send({ ok: false, output: "failed with Bearer supersecret123 and sk-proj-abcdef123456", error: "boom" }).expect(200);
    const audit = await client().get(`/api/companies/${companyId}/endpoints/audit`);
    expect(audit.status).toBe(200);
    expect(audit.body.items).toHaveLength(2);
    const failed = audit.body.items.find((item: { outcome: string }) => item.outcome === "failed");
    const enqueued = audit.body.items.find((item: { outcome: string }) => item.outcome === "enqueued");
    expect(failed).toMatchObject({ taskId: queued.body.taskId, botName: "Desktop" });
    expect(enqueued).toMatchObject({ kind: "read_file" });
    expect(audit.body.stats).toEqual({ total: 2, enqueued: 1, completed: 0, failed: 1, denied: 0 });
    const apiJson = JSON.stringify(audit.body);
    expect(apiJson).not.toContain("supersecret123");
    expect(apiJson).not.toContain("sk-proj-abcdef123456");
    expect(failed.summary).toContain("[REDACTED]");
    const rows = await db.execute(sql`SELECT action, details FROM activity_log
      WHERE company_id = ${companyId} AND entity_type = 'personal_endpoint_task' ORDER BY created_at, id`);
    expect(rows.map((row) => row.action).sort()).toEqual(["endpoint_task.enqueued", "endpoint_task.failed"]);
    const storedJson = JSON.stringify(rows.map((row) => row.details));
    expect(storedJson).not.toContain("supersecret123");
    expect(storedJson).not.toContain("sk-proj-abcdef123456");
    expect(storedJson).toContain("[REDACTED]");
  });

  it("enforces same-company agent and viewer 403s while member, admin, and local_implicit can manage", async () => {
    const companyId = await seedCompany([["viewer", "viewer"], ["member", "member"], ["admin", "admin"]]);
    const userActor = (userId: string): Request["actor"] => ({ type: "board", source: "session", userId, companyIds: [companyId] });
    const body = { allowedFolders: [{ path: "/work/rbac", mode: "rw" }] };
    const denied = await pair(companyId), deniedUrl = manage(companyId, denied.deviceId);
    for (const deniedClient of [client({ type: "agent", companyId, agentId: "agent-1" }), client(userActor("viewer"))]) {
      expect((await deniedClient.patch(`${deniedUrl}/folders`).send(body)).status).toBe(403);
      expect((await deniedClient.delete(deniedUrl)).status).toBe(403);
    }
    for (const actor of [userActor("member"), userActor("admin"), board]) {
      const paired = await pair(companyId), url = manage(companyId, paired.deviceId);
      expect((await client(actor).patch(`${url}/folders`).send(body)).status).toBe(200);
      expect((await client(actor).delete(url)).status).toBe(200);
    }
  });
});
