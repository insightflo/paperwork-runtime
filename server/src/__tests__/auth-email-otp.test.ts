import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authUsers,
  authVerifications,
  boardApiKeys,
  createDb,
  startEmbeddedPostgresTestDatabase,
} from "@paperwork/db";
import { createApp } from "../app.js";
import { createMutableBetterAuthRuntime } from "../auth/mutable-better-auth.js";
import { EMAIL_OTP_DISABLED_PATHS } from "../auth/email-otp.js";
import { createEmailOtpGuardMiddleware } from "../auth/email-otp-guard.js";
import { buildHttpErrorLogProps } from "../middleware/logger.js";
import type { Config } from "../config.js";
import { hashBearerToken } from "../services/board-auth.js";
import { instanceSettingsService } from "../services/index.js";

const SEND_PATH = "/api/auth/email-otp/send-verification-otp";
const SIGN_IN_PATH = "/api/auth/sign-in/email-otp";
const EMAIL_TEST_PATH = "/api/instance/settings/general/email/test";
const MASTER_KEY_A = "a1".repeat(32);
const MASTER_KEY_B = "b2".repeat(32);
const NONADMIN_TOKEN = "pwk_board_nonadmin_test_token";
const OTP_EMAIL = "otp-login@example.com";

const authConfig = {
  deploymentMode: "authenticated",
  authBaseUrlMode: "auto",
  authDisableSignUp: true,
  authSocialProviders: [],
  allowedHostnames: [],
} as unknown as Config;

type Runtime = ReturnType<typeof createMutableBetterAuthRuntime>;
type TestDb = ReturnType<typeof createDb>;
type AppHandle = Awaited<ReturnType<typeof makeApp>>;

function makeRuntime(db: TestDb) {
  return createMutableBetterAuthRuntime({
    db,
    config: authConfig,
    trustedOrigins: [],
    loadEffectiveAuthConfig: () => instanceSettingsService(db).resolveEffectiveAuthConfig(),
  });
}

async function makeApp(db: TestDb, deploymentMode: "authenticated" | "local_trusted", runtime?: Runtime) {
  const localPluginDir = await mkdtemp(path.join(tmpdir(), "w10a-auth-plugins-"));
  const app = await createApp(db, {
    uiMode: "none",
    serverPort: 3100,
    storageService: {} as never,
    deploymentMode,
    deploymentExposure: "public",
    allowedHostnames: [],
    bindHost: "127.0.0.1",
    authReady: true,
    companyDeletionEnabled: false,
    localPluginDir,
    ...(runtime ? {
      betterAuthHandler: runtime.handler,
      resolveSession: runtime.resolveSession,
      getAuthCapabilities: runtime.getPublicAuthCapabilities,
      onSocialAuthChanged: () => runtime.reloadSocialProviders(),
    } : {}),
  });
  return { app, localPluginDir };
}

async function closeApp(handle: AppHandle) {
  await handle.app.runtimeShutdown.dispose();
  await rm(handle.localPluginDir, { recursive: true, force: true });
}

describe("Email OTP real app wiring", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: TestDb;
  let runtime: Runtime;
  let authApp: AppHandle;
  let localApp: AppHandle;

  const verificationRows = () => db.select().from(authVerifications);

  beforeAll(async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "wave10-test-secret");
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", MASTER_KEY_A);
    vi.stubEnv("PAPERWORK_AUTH_RESET_WEBHOOK_URL", "");
    vi.stubEnv("PAPERCLIP_AUTH_RESET_WEBHOOK_URL", "");
    for (const key of ["PAPERWORK_SMTP_HOST", "PAPERWORK_SMTP_PORT", "PAPERWORK_SMTP_SECURE", "PAPERWORK_SMTP_FROM", "PAPERWORK_SMTP_USER", "PAPERWORK_SMTP_PASS"]) {
      vi.stubEnv(key, "");
    }

    tempDb = await startEmbeddedPostgresTestDatabase("w10a-email-otp-");
    db = createDb(tempDb.connectionString);
    await instanceSettingsService(db).updateGeneral({
      emailDelivery: {
        enabled: true,
        host: "127.0.0.1",
        port: 1,
        secure: false,
        from: "ops@example.com",
        user: "mailer",
        password: "smtp-password",
      },
      authMethods: {
        emailPassword: { enabled: false },
        emailOtp: { enabled: true },
      },
    });

    const now = new Date();
    await db.insert(authUsers).values({
      id: "nonadmin-user",
      email: "nonadmin@example.com",
      name: "Non Admin",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(boardApiKeys).values({
      userId: "nonadmin-user",
      name: "nonadmin test key",
      keyHash: hashBearerToken(NONADMIN_TOKEN),
      expiresAt: new Date(Date.now() + 60_000),
    });

    runtime = makeRuntime(db);
    await runtime.init();
    authApp = await makeApp(db, "authenticated", runtime);
    localApp = await makeApp(db, "local_trusted");
  }, 120_000);

  afterAll(async () => {
    await closeApp(authApp);
    await closeApp(localApp);
    await db.$client.end();
    await tempDb.cleanup();
    vi.unstubAllEnvs();
  }, 120_000);

  it("exposes email OTP capabilities through the real providers route", async () => {
    const res = await request(authApp.app).get("/api/auth/providers");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      providers: [],
      methods: { emailPassword: false, emailOtp: true, passwordResetAvailable: true },
    });
  });

  it.each([
    { email: "oracle@example.com", type: "forget-password" },
    { email: "oracle@example.com", type: "email-verification" },
    { email: "oracle@example.com" },
  ])("rejects non-sign-in or missing OTP type without creating verification rows: %o", async (body) => {
    const res = await request(authApp.app).post(SEND_PATH).send(body);
    expect(res.status).toBe(400);
    expect(await verificationRows()).toHaveLength(0);
  });

  it("returns 404 for every disabled Email OTP password-reset and verification path", async () => {
    for (const pathSuffix of EMAIL_OTP_DISABLED_PATHS) {
      const res = await request(authApp.app)
        .post(`/api/auth${pathSuffix}`)
        .send({ email: OTP_EMAIL, otp: "123456", type: "sign-in" });
      expect(res.status).toBe(404);
    }
  });

  it("rejects missing and non-string email before rate-limit buckets on both guarded endpoints", async () => {
    for (const [pathSuffix, extra] of [
      [SEND_PATH, { type: "sign-in" }],
      [SIGN_IN_PATH, { otp: "123456" }],
    ] as const) {
      for (const body of [{ ...extra }, { ...extra, email: 42 }]) {
        const res = await request(authApp.app).post(pathSuffix).send(body);
        expect(res.status).toBe(400);
      }
    }
  });

  it("rate-limits the sixth send and sixth sign-in by email despite rotating x-forwarded-for", async () => {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await request(authApp.app)
        .post(SEND_PATH)
        .set("x-forwarded-for", `198.51.100.${attempt}`)
        .send({ email: OTP_EMAIL, type: "sign-in" });
      expect(res.status).not.toBe(429);
    }
    const blockedSend = await request(authApp.app)
      .post(SEND_PATH)
      .set("x-forwarded-for", "198.51.100.6")
      .send({ email: OTP_EMAIL, type: "sign-in" });
    expect(blockedSend.status).toBe(429);
    expect(Number(blockedSend.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await request(authApp.app)
        .post(SIGN_IN_PATH)
        .set("x-forwarded-for", `203.0.113.${attempt}`)
        .send({ email: OTP_EMAIL, otp: "000000" });
      expect(res.status).not.toBe(429);
    }
    const blockedSignIn = await request(authApp.app)
      .post(SIGN_IN_PATH)
      .set("x-forwarded-for", "203.0.113.6")
      .send({ email: OTP_EMAIL, otp: "000000" });
    expect(blockedSignIn.status).toBe(429);
    expect(Number(blockedSignIn.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  });

  it("normalizes guarded path variants before validation and rate limiting", async () => {
    const variants = [`${SEND_PATH}/`, `//api/auth/email-otp/send-verification-otp`, SEND_PATH.toUpperCase()];
    for (const [index, variant] of variants.entries()) {
      const guardApp = express().use(express.json()).use(createEmailOtpGuardMiddleware({ maxAttempts: 1 }));
      const missing = await request(guardApp).post(variant).send({ type: "sign-in" });
      expect(missing.status).toBe(400);
      const email = `variant-${index}@example.com`;
      await request(guardApp).post(variant).send({ email, type: "sign-in" });
      const blocked = await request(guardApp).post(variant).send({ email, type: "sign-in" });
      expect(blocked.status).toBe(429);
    }
  });

  it("redacts SMTP credentials, recipient emails, and OTP codes in error log props", () => {
    const cases = [
      ["POST", EMAIL_TEST_PATH, 502, {
        recipientEmail: "admin@example.com",
        draft: { password: "draft-secret" },
        emailDelivery: { password: "saved-secret" },
      }, ["admin@example.com", "draft-secret", "saved-secret"]],
      ["PATCH", "/api/instance/settings/general", 400, {
        recipientEmail: "admin@example.com",
        draft: { password: "draft-secret" },
        emailDelivery: { password: "saved-secret" },
      }, ["admin@example.com", "draft-secret", "saved-secret"]],
      ["POST", SIGN_IN_PATH, 401, { email: OTP_EMAIL, otp: "123456" }, ["123456"]],
    ] as const;
    for (const [method, url, statusCode, body, secrets] of cases) {
      for (const useContext of [false, true]) {
        const req = { method, url, originalUrl: url, body, params: {}, query: {} };
        const res = { statusCode, ...(useContext ? { __errorContext: { error: { message: "boom" }, reqBody: body } } : {}) };
        const serialized = JSON.stringify(buildHttpErrorLogProps(req, res));
        for (const secret of secrets) expect(serialized).not.toContain(secret);
        expect(serialized).toContain("[REDACTED]");
      }
    }
  });

  it("boots the corrupt-decrypt zero-method emergency fallback into public auth capabilities", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", MASTER_KEY_B);
    const fallbackRuntime = makeRuntime(db);
    await fallbackRuntime.init();
    expect(fallbackRuntime.getPublicAuthCapabilities()).toEqual({
      providers: [],
      methods: { emailPassword: true, emailOtp: false, passwordResetAvailable: false },
    });
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", MASTER_KEY_A);
  });

  it("rejects SMTP test host-swap password reuse", async () => {
    const res = await request(localApp.app).post(EMAIL_TEST_PATH).send({
      recipientEmail: "admin@example.com",
      draft: { host: "evil.example.com" },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/password/i);
  });

  it("requires an explicit recipientEmail for local_implicit admins", async () => {
    const res = await request(localApp.app).post(EMAIL_TEST_PATH).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/recipientEmail/i);
  });

  it("rejects non-admin callers of the SMTP test route", async () => {
    const res = await request(authApp.app)
      .post(EMAIL_TEST_PATH)
      .set("authorization", `Bearer ${NONADMIN_TOKEN}`)
      .send({ recipientEmail: "nonadmin@example.com" });
    expect(res.status).toBe(403);
  });
});
