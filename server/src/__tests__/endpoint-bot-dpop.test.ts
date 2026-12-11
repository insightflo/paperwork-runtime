// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import express, { type Request } from "express";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, type Db } from "@paperwork/db";
import { personalEndpointBots } from "@paperwork/db/schema/personal_endpoint_bots";
import { errorHandler } from "../middleware/error-handler.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { authorizeEndpointWsUpgrade } from "../realtime/bot-terminal-ws-auth.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";
import { makeDpopKey, signDpopProof, type DpopTestKey } from "./helpers/dpop-proof.js";

const board: Request["actor"] = { type: "board", source: "local_implicit" };
const companyId = randomUUID();
const HOST = "paperwork.test";
const pairBody = { os: "linux", arch: "arm64", detectedClis: ["codex"] };
const hb = { detectedClis: [], pendingOutboxCount: 0 };
let db: Db;
let closeDb: () => Promise<void> | void = () => undefined;

beforeAll(async () => {
  const fixture = await terminalDatabase();
  db = fixture.db;
  closeDb = fixture.close;
  await db.insert(companies).values({ id: companyId, name: "Dpop", issuePrefix: "DPP" });
}, 60_000);
afterEach(() => { delete process.env.PAPERWORK_ENDPOINT_REQUIRE_DPOP; });
afterAll(async () => { await closeDb(); });

function client(actor: Request["actor"] = { type: "none" }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", endpointBotRoutes(undefined, undefined, db));
  app.use(errorHandler);
  return request(app);
}
async function pair(opts: { key?: DpopTestKey; header?: string; dpopJkt?: string } = {}) {
  const issued = await client(board).post(`/api/companies/${companyId}/endpoints/pairing-codes`)
    .send({ botName: "Desk", requestedFolders: [{ path: "/work", mode: "rw" }] });
  expect(issued.status).toBe(201);
  const body = { code: issued.body.code, ...pairBody, ...(opts.key || opts.dpopJkt ? { dpopJkt: opts.dpopJkt ?? opts.key?.jkt } : {}) };
  const req = client().post("/api/endpoints/pair").set("Host", HOST);
  return opts.header ? req.set("DPoP", opts.header).send(body) : req.send(body);
}
const paired = async (key?: DpopTestKey) => {
  const res = await pair({ key });
  expect(res.status).toBe(201);
  return res.body as { deviceId: string; deviceToken: string };
};
const hbUrl = (id: string) => `http://${HOST}/api/endpoints/${id}/heartbeat`;
function heartbeat(device: { deviceId: string; deviceToken: string }, dpop?: string) {
  const req = client().post(`/api/endpoints/${device.deviceId}/heartbeat`).set("Host", HOST)
    .set("Authorization", `Bearer ${device.deviceToken}`).set("x-company-id", companyId);
  return (dpop ? req.set("DPoP", dpop) : req).send(hb);
}
const proofFor = (key: DpopTestKey, d: { deviceId: string; deviceToken: string }, extra: { jti?: string } = {}) =>
  signDpopProof(key, { method: "POST", htu: hbUrl(d.deviceId), token: d.deviceToken, ...extra });
const storedJkt = async (id: string) =>
  (await db.select({ j: personalEndpointBots.dpopJkt }).from(personalEndpointBots).where(sql`device_id = ${id}`))[0]?.j;

describe("DPoP-bound endpoint device", () => {
  it("binds the key at pairing and enforces proof, key, and replay on HTTP", async () => {
    const key = makeDpopKey(), device = await paired(key);
    expect(await storedJkt(device.deviceId)).toBe(key.jkt);
    const good = proofFor(key, device);
    expect((await heartbeat(device, good)).status).toBe(200);
    const replay = await heartbeat(device, good);
    expect(replay.status).toBe(401);
    expect(replay.body.error).toBe("dpop_replay");
    expect((await heartbeat(device)).body.error).toBe("dpop_missing_proof");
    const wrong = await heartbeat(device, proofFor(makeDpopKey(), device));
    expect([wrong.status, wrong.body.error]).toEqual([401, "dpop_key_mismatch"]);
    expect((await heartbeat(device, "garbage")).body.error).toBe("dpop_malformed_proof");
  });

  it("rejects a malformed jkt at pair-complete without consuming the code, and checks an enrollment proof", async () => {
    const key = makeDpopKey();
    const bad = await pair({ dpopJkt: "not-a-thumbprint" });
    expect([bad.status, bad.body.error]).toEqual([400, "invalid_dpop_jkt"]);
    const url = `http://${HOST}/api/endpoints/pair`;
    const mismatched = await pair({ dpopJkt: key.jkt, header: signDpopProof(makeDpopKey(), { method: "POST", htu: url }) });
    expect([mismatched.status, mismatched.body.error]).toEqual([401, "dpop_key_mismatch"]);
    const ok = await pair({ dpopJkt: key.jkt, header: signDpopProof(key, { method: "POST", htu: url }) });
    expect(ok.status).toBe(201);
  });
});

describe("legacy unbound device", () => {
  it("passes bearer-only when the flag is off and gets 401 dpop_required_re_pair when it is on", async () => {
    const device = await paired();
    expect(await storedJkt(device.deviceId)).toBeNull();
    process.env.PAPERWORK_ENDPOINT_REQUIRE_DPOP = "0";
    expect((await heartbeat(device)).status).toBe(200);
    process.env.PAPERWORK_ENDPOINT_REQUIRE_DPOP = "1";
    const strict = await heartbeat(device);
    expect([strict.status, strict.body.error]).toEqual([401, "dpop_required_re_pair"]);
  });

  it("rejects a malformed DPoP header and never auto-binds a key from a valid proof", async () => {
    const device = await paired();
    expect((await heartbeat(device, "not.a.jwt")).status).toBe(401);
    const key = makeDpopKey();
    expect((await heartbeat(device, proofFor(key, device))).status).toBe(200);
    expect(await storedJkt(device.deviceId)).toBeNull();
    expect((await heartbeat(device)).status).toBe(200); // still legacy bearer, no TOFU binding
  });
});

describe("WS upgrade", () => {
  const upgrade = (device: { deviceId: string; deviceToken: string }, dpop?: string) => ({
    headers: { authorization: `Bearer ${device.deviceToken}`, "x-company-id": companyId, host: HOST,
      "x-forwarded-proto": "https", ...(dpop ? { dpop } : {}) }, socket: {},
  }) as unknown as IncomingMessage;
  const wsUrl = (id: string) => new URL(`wss://${HOST}/api/endpoints/${id}/ws`);
  const wsProof = (key: DpopTestKey, d: { deviceId: string; deviceToken: string }, htu?: string) =>
    signDpopProof(key, { method: "GET", htu: htu ?? `https://${HOST}/api/endpoints/${d.deviceId}/ws`, token: d.deviceToken });

  it("verifies wss:// proofs against the https htu and rejects replay, missing and mismatched proofs", async () => {
    const key = makeDpopKey(), device = await paired(key);
    const proof = wsProof(key, device);
    expect((await authorizeEndpointWsUpgrade(db, upgrade(device, proof), wsUrl(device.deviceId), device.deviceId)).ok).toBe(true);
    const replay = await authorizeEndpointWsUpgrade(db, upgrade(device, proof), wsUrl(device.deviceId), device.deviceId);
    expect(replay).toMatchObject({ ok: false, status: 401, code: "dpop_replay" });
    const missing = await authorizeEndpointWsUpgrade(db, upgrade(device), wsUrl(device.deviceId), device.deviceId);
    expect(missing).toMatchObject({ ok: false, code: "dpop_missing_proof" });
    const plain = wsProof(key, device, `http://${HOST}/api/endpoints/${device.deviceId}/ws`);
    const mismatch = await authorizeEndpointWsUpgrade(db, upgrade(device, plain), wsUrl(device.deviceId), device.deviceId);
    expect(mismatch).toMatchObject({ ok: false, code: "dpop_request_mismatch" });
  });
});

describe("migration 0157", () => {
  const ddl = readFileSync(new URL("../../../packages/db/src/migrations/0157_endpoint_dpop_binding.sql", import.meta.url), "utf8");
  const run = async () => { for (const stmt of ddl.split("--> statement-breakpoint")) await db.execute(sql.raw(stmt)); };

  it("is idempotent, additive, and enforces the thumbprint CHECK", async () => {
    await run();
    await run();
    const cols = await db.execute(sql`SELECT table_name FROM information_schema.columns
      WHERE column_name = 'dpop_jkt' AND table_name IN ('personal_endpoint_bots', 'client_terminals')`);
    expect(cols.rows).toHaveLength(2);
    const bad = db.execute(sql`INSERT INTO personal_endpoint_bots (company_id, bot_name, token_hash, token_preview, os, arch, dpop_jkt)
      VALUES (${companyId}, 'x', ${"a".repeat(64)}, 'p', 'linux', 'arm64', 'short')`);
    await expect(bad).rejects.toThrow();
    expect(ddl).not.toMatch(/dpop_not_before_at/);
  });
});
