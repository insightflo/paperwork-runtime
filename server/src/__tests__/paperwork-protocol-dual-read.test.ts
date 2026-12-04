import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agentApiKeys, agents, boardApiKeys } from "@paperclipai/db";
import { createLocalAgentJwt, verifyLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import {
  CONFIG_HYGIENE_WARNINGS_HEADER,
  LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER,
  setConfigHygieneWarningsHeader,
} from "../services/config-hygiene-warnings.js";

const ORIGINAL_ENV = { ...process.env };

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function fakeDb(agent: Record<string, unknown>) {
  const rows = new Map<unknown, Record<string, unknown>[]>([
    [boardApiKeys, []],
    [agents, [agent]],
    [agentApiKeys, []],
  ]);
  return {
    select: () => ({ from: (table: unknown) => ({ where: async () => rows.get(table) ?? [] }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: (_table: unknown) => ({ values: async () => [] }),
  } as any;
}

function appFor(db: any) {
  const app = express();
  app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
  app.get("/actor", (req, res) => res.json(req.actor));
  app.use(errorHandler);
  return app;
}

function signTokenWithClaims(secret: string, instanceId: string, claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const key = createHmac("sha256", secret).update(`jwt:${instanceId}:${claims.company_id}`).digest("hex");
  const sig = createHmac("sha256", key).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${sig}`;
}

describe("paperwork protocol dual-read", () => {
  beforeEach(() => {
    restoreEnv();
    delete process.env.PAPERWORK_AGENT_JWT_SECRET;
    delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    delete process.env.PAPERWORK_AGENT_JWT_ISSUER;
    delete process.env.PAPERCLIP_AGENT_JWT_ISSUER;
    delete process.env.PAPERWORK_AGENT_JWT_AUDIENCE;
    delete process.env.PAPERCLIP_AGENT_JWT_AUDIENCE;
    delete process.env.PAPERWORK_AGENT_JWT_DISABLE_LEGACY_FALLBACK;
    delete process.env.PAPERCLIP_AGENT_JWT_DISABLE_LEGACY_FALLBACK;
  });

  afterEach(restoreEnv);

  it("prefers x-paperwork-run-id over x-paperclip-run-id and accepts legacy header", async () => {
    const app = appFor(fakeDb({ id: "agent-1", companyId: "company-1", status: "active" }));

    const both = await request(app)
      .get("/actor")
      .set("x-paperwork-run-id", "run-paperwork")
      .set("x-paperclip-run-id", "run-legacy");
    expect(both.status).toBe(200);
    expect(both.body.runId).toBe("run-paperwork");

    const legacyOnly = await request(app)
      .get("/actor")
      .set("x-paperclip-run-id", "run-legacy-only");
    expect(legacyOnly.status).toBe(200);
    expect(legacyOnly.body.runId).toBe("run-legacy-only");
  });

  it("rejects mismatched x-paperwork-run-id against signed agent JWT", async () => {
    process.env.PAPERWORK_AGENT_JWT_SECRET = "dual-read-secret";
    const db = {
      ...fakeDb({ id: "agent-1", companyId: "company-1", status: "active" }),
      insert: (table: unknown) => ({
        values: async () => (table === activityLog ? [] : []),
      }),
    } as any;
    const token = createLocalAgentJwt("agent-1", "company-1", "pi_local", "run-signed");

    const res = await request(appFor(db))
      .get("/actor")
      .set("Authorization", `Bearer ${token}`)
      .set("x-paperwork-run-id", "run-wrong");
    expect(res.status).toBe(422);
    expect(res.body.error).toContain("X-Paperwork-Run-Id / X-Paperclip-Run-Id");
  });

  it("accepts both paperwork and paperclip JWT issuer/audience when defaults are active", () => {
    process.env.PAPERWORK_AGENT_JWT_SECRET = "dual-read-secret";
    const now = Math.floor(Date.now() / 1000);
    const base = { sub: "agent-1", company_id: "company-1", adapter_type: "pi_local", run_id: "run-1", iat: now, exp: now + 300 };

    const paperworkToken = signTokenWithClaims("dual-read-secret", "default", { ...base, iss: "paperwork", aud: "paperwork-api" });
    const legacyToken = signTokenWithClaims("dual-read-secret", "default", { ...base, iss: "paperclip", aud: "paperclip-api" });

    expect(verifyLocalAgentJwt(paperworkToken)?.iss).toBe("paperwork");
    expect(verifyLocalAgentJwt(legacyToken)?.iss).toBe("paperclip");

    process.env.PAPERWORK_AGENT_JWT_ISSUER = "paperwork";
    process.env.PAPERWORK_AGENT_JWT_AUDIENCE = "paperwork-api";
    expect(verifyLocalAgentJwt(legacyToken)?.aud).toBe("paperclip-api");
  });

  it("rejects wrong custom issuer/audience and enforces disableLegacyFallback", () => {
    process.env.PAPERWORK_AGENT_JWT_SECRET = "dual-read-secret";
    const now = Math.floor(Date.now() / 1000);
    const base = { sub: "agent-1", company_id: "company-1", adapter_type: "pi_local", run_id: "run-1", iat: now, exp: now + 300 };

    const legacyToken = signTokenWithClaims("dual-read-secret", "default", { ...base, iss: "paperclip", aud: "paperclip-api" });

    process.env.PAPERWORK_AGENT_JWT_ISSUER = "custom-issuer";
    process.env.PAPERWORK_AGENT_JWT_AUDIENCE = "custom-api";
    expect(verifyLocalAgentJwt(legacyToken)).toBeNull();

    process.env.PAPERWORK_AGENT_JWT_ISSUER = "paperwork";
    process.env.PAPERWORK_AGENT_JWT_AUDIENCE = "paperwork-api";
    process.env.PAPERWORK_AGENT_JWT_DISABLE_LEGACY_FALLBACK = "true";
    expect(verifyLocalAgentJwt(legacyToken)).toBeNull();

    const paperworkToken = signTokenWithClaims("dual-read-secret", "default", { ...base, iss: "paperwork", aud: "paperwork-api" });
    expect(verifyLocalAgentJwt(paperworkToken)?.iss).toBe("paperwork");
  });

  it("emits both X-Paperwork-Config-Warnings and X-Paperclip-Config-Warnings headers", () => {
    const headers = new Map<string, string>();
    const res = { setHeader: (name: string, value: string) => headers.set(name, value) };
    const warnings = [{ code: "workflow_serial_llm_depth_high", severity: "warn" as const, message: "too deep" }];

    setConfigHygieneWarningsHeader(res, warnings);

    expect(CONFIG_HYGIENE_WARNINGS_HEADER).toBe("X-Paperwork-Config-Warnings");
    expect(LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER).toBe("X-Paperclip-Config-Warnings");
    expect(headers.get("X-Paperwork-Config-Warnings")).toBe(JSON.stringify(warnings));
    expect(headers.get("X-Paperclip-Config-Warnings")).toBe(JSON.stringify(warnings));
  });
});
