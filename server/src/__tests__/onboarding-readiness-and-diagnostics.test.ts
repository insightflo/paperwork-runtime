import { exec, execFile, execFileSync, fork, spawn, spawnSync } from "node:child_process";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import type { DeploymentMode } from "@paperwork/shared";
import { healthRoutes } from "../routes/health.js";
import { serverVersion } from "../version.js";

vi.mock("node:child_process", { spy: true });

type Actor = Record<string, unknown> | undefined;
type Rows = Array<Record<string, unknown>>;

const READINESS_PATH = "/api/health/onboarding-readiness";
const providers = ["google", "github", "microsoft", "kakao", "naver"];
const ENV_KEYS = [
  ...["SMTP_HOST", "SMTP_FROM", "SMTP_PASSWORD", "PUBLIC_URL", "AUTH_PUBLIC_BASE_URL"]
    .flatMap((suffix) => [`PAPERWORK_${suffix}`, `PAPERCLIP_${suffix}`]),
  "BETTER_AUTH_URL", "BETTER_AUTH_BASE_URL",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY", "DEVIN_API_KEY", "COMMAND_CODE_API_KEY", "PAPERCLIP_DEV_SERVER_STATUS_FILE",
  ...providers.flatMap((provider) => {
    const key = provider.toUpperCase();
    return ["PAPERWORK", "PAPERCLIP"].flatMap((prefix) => [
      `${prefix}_AUTH_${key}_CLIENT_ID`, `${prefix}_AUTH_${key}_CLIENT_SECRET`,
    ]);
  }),
  ...["CLIENT_ID", "CLIENT_SECRET"].flatMap((suffix) => [
    `PAPERWORK_AUTH_OIDC_${suffix}`, `PAPERCLIP_AUTH_OIDC_${suffix}`,
  ]),
];
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

function createApp(actor: Actor, options: { db?: Db; deploymentMode?: DeploymentMode } = {}) {
  const app = express();
  app.use((req, _res, next) => {
    if (actor !== undefined) (req as any).actor = actor;
    next();
  });
  app.use("/api/health", healthRoutes(options.db, {
    deploymentMode: options.deploymentMode ?? "authenticated",
    deploymentExposure: "private",
    authReady: true,
    companyDeletionEnabled: true,
  }));
  return app;
}

function fakeDb(input: { general?: Record<string, unknown>; inviteRows?: Rows } = {}): Db {
  const queryRows = (rows: unknown[]) => Object.assign(Promise.resolve(rows), {
    limit: () => Promise.resolve(rows),
  });
  return {
    select(fields: Record<string, unknown>) {
      const rows = "general" in fields ? [{ general: input.general ?? {} }] : input.inviteRows ?? [];
      return { from: () => queryRows(rows) };
    },
  } as unknown as Db;
}

function boardAdmin(): Record<string, unknown> {
  return { type: "board", source: "session", userId: "admin-user", companyIds: ["company-1"], isInstanceAdmin: true };
}
function localImplicitBoard(): Record<string, unknown> {
  return { type: "board", source: "local_implicit", userId: "local-board", companyIds: ["company-1"] };
}
function agentActor(): Record<string, unknown> {
  return { type: "agent", source: "agent_key", agentId: "agent-1", companyId: "company-1", keyId: "key-1" };
}

async function readinessStatus(actor: Actor, deploymentMode: DeploymentMode = "authenticated") {
  return (await request(createApp(actor, { deploymentMode })).get(READINESS_PATH)).status;
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  vi.clearAllMocks();
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("GET /api/health/onboarding-readiness actor gate", () => {
  it("returns 401 when the actor is missing or explicitly none", async () => {
    expect(await readinessStatus(undefined)).toBe(401);
    const response = await request(createApp({ type: "none", source: "none" })).get(READINESS_PATH);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Authentication required" });
  });

  it("returns 403 for an agent actor even when deploymentMode is local_trusted", async () => {
    expect(await readinessStatus(agentActor(), "local_trusted")).toBe(403);
    expect(await readinessStatus(agentActor(), "authenticated")).toBe(403);
  });

  it("returns 403 for non-admin board member, viewer, and pending-user actors", async () => {
    const memberships = [
      { membershipRole: "member", status: "active" },
      { membershipRole: "viewer", status: "active" },
      { membershipRole: null, status: "pending" },
    ];
    for (const [index, membership] of memberships.entries()) {
      expect(await readinessStatus({
        type: "board", source: "session", userId: `user-${index}`, companyIds: ["company-1"],
        isInstanceAdmin: false, onBehalfOfMemberships: [{ companyId: "company-1", ...membership }],
      })).toBe(403);
    }
  });

  it("returns 200 with no-store for instance admins and local implicit board actors", async () => {
    for (const actor of [boardAdmin(), localImplicitBoard()]) {
      const response = await request(createApp(actor)).get(READINESS_PATH);
      expect(response.status).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body.ok).toBe(true);
    }
  });
});

describe("onboarding readiness diagnostics", () => {
  it("returns a secret-free UI-compatible snapshot with aggregate invite counts", async () => {
    Object.assign(process.env, {
      PAPERWORK_SMTP_HOST: "smtp.example.test", PAPERWORK_SMTP_FROM: "onboarding@example.test",
      PAPERWORK_SMTP_PASSWORD: "smtp-password-secret", PAPERWORK_AUTH_GOOGLE_CLIENT_ID: "google-client-id",
      PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET: "google-client-secret", ANTHROPIC_API_KEY: "anthropic-secret-value",
      OPENAI_API_KEY: "openai-secret-value", DEVIN_API_KEY: "devin-secret-value",
      COMMAND_CODE_API_KEY: "commandcode-secret-value", PAPERWORK_PUBLIC_URL: "https://join.example.test",
    });
    const now = Date.now();
    const inviteRows = [
      { expiresAt: new Date(now + 60_000), revokedAt: null, acceptedAt: null, tokenHash: "raw-invite-token-value", targetEmail: "invitee@example.test" },
      { expiresAt: new Date(now - 60_000), revokedAt: null, acceptedAt: null },
      { expiresAt: new Date(now + 60_000), revokedAt: new Date(now - 30_000), acceptedAt: null },
      { expiresAt: new Date(now + 60_000), revokedAt: null, acceptedAt: new Date(now - 20_000) },
    ];
    const db = fakeDb({ general: { diagnosticSecret: "encrypted-material-secret" }, inviteRows });
    const response = await request(createApp(boardAdmin(), { db }))
      .get(READINESS_PATH)
      .set("x-forwarded-proto", "https")
      .set("x-forwarded-host", "join.example.test");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true, deploymentMode: "authenticated", httpsOk: true, originMismatch: false,
      hasEmailDelivery: true, hasSocialAuth: true,
      inviteSummary: { active: 1, expired: 1, revoked: 1, accepted: 1 },
      invites: { active: 1, expired: 1, revoked: 1, accepted: 1 },
    });
    expect(response.body.origin).toEqual({
      expectedOrigin: "https://join.example.test", detectedOrigin: "https://join.example.test", matches: true,
    });
    for (const adapterType of ["claude_local", "codex_local", "pi_local", "devin_local", "commandcode_local"]) {
      expect(response.body.adapters[adapterType]).toMatchObject({ registered: true, envReady: true });
    }
    expect(Array.isArray(response.body.checks)).toBe(true);
    expect(Array.isArray(response.body.nextSteps)).toBe(true);

    const serialized = JSON.stringify(response.body);
    for (const secret of [
      "smtp-password-secret", "google-client-secret", "anthropic-secret-value", "openai-secret-value",
      "devin-secret-value", "commandcode-secret-value", "raw-invite-token-value", "invitee@example.test",
      "encrypted-material-secret",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("restricts forwarded proto to http/https and reports origin mismatches", async () => {
    process.env.PAPERWORK_PUBLIC_URL = "https://join.example.test";
    const app = createApp(boardAdmin());
    const invalid = await request(app).get(READINESS_PATH)
      .set("x-forwarded-proto", "javascript:")
      .set("x-forwarded-host", "join.example.test");
    expect(invalid.status).toBe(200);
    expect(invalid.body.origin).toEqual({
      expectedOrigin: "https://join.example.test", detectedOrigin: null, matches: false,
    });
    expect(invalid.body.originMismatch).toBe(true);
    expect(invalid.body.checks.find((check: { code: string }) => check.code === "public_origin")?.level).toBe("fail");

    const mismatch = await request(app).get(READINESS_PATH)
      .set("x-forwarded-proto", "https")
      .set("x-forwarded-host", "other.example.test");
    expect(mismatch.body.origin).toEqual({
      expectedOrigin: "https://join.example.test", detectedOrigin: "https://other.example.test", matches: false,
    });
    expect(mismatch.body.originMismatch).toBe(true);
  });

  it("does not spawn child processes while serving readiness", async () => {
    vi.clearAllMocks();
    const response = await request(createApp(boardAdmin())).get(READINESS_PATH);
    expect(response.status).toBe(200);
    for (const processFn of [spawn, spawnSync, exec, execFile, execFileSync, fork]) {
      expect(processFn).not.toHaveBeenCalled();
    }
  });
});

describe("GET /api/health compatibility", () => {
  it("preserves the exact no-database health response", async () => {
    const response = await request(createApp(undefined)).get("/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "ok", version: serverVersion });
  });

  it("keeps existing health fields and adds boolean onboardingHints when db-backed", async () => {
    Object.assign(process.env, {
      PAPERWORK_SMTP_HOST: "smtp.example.test", PAPERWORK_SMTP_FROM: "onboarding@example.test",
      PAPERWORK_AUTH_GOOGLE_CLIENT_ID: "google-client-id", PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET: "google-client-secret",
    });
    const app = createApp(undefined, { db: fakeDb(), deploymentMode: "local_trusted" });
    const response = await request(app).get("/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "ok", version: serverVersion, deploymentMode: "local_trusted", deploymentExposure: "private",
      authReady: true, bootstrapStatus: "ready", bootstrapInviteActive: false,
      features: { companyDeletionEnabled: true },
      onboardingHints: { hasEmailDelivery: true, hasSocialAuth: true },
    });
    expect(typeof response.body.onboardingHints.hasEmailDelivery).toBe("boolean");
    expect(typeof response.body.onboardingHints.hasSocialAuth).toBe("boolean");
  });
});
