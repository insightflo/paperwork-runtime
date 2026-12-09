import express, { type Request as ExpressRequest, type RequestHandler } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import type { Config } from "../config.js";
import type { SocialAuthProvider } from "../auth/social-providers.js";
import { createMutableBetterAuthRuntime, type BetterAuthInstance } from "../auth/mutable-better-auth.js";
import { errorHandler } from "../middleware/index.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";

const mockInstanceSettingsService = vi.hoisted(() => ({
  getGeneral: vi.fn(), getExperimental: vi.fn(), updateGeneral: vi.fn(), updateExperimental: vi.fn(), listCompanyIds: vi.fn(),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
vi.mock("../services/index.js", () => ({ instanceSettingsService: () => mockInstanceSettingsService, logActivity: mockLogActivity }));

const GOOGLE: SocialAuthProvider = { id: "google", label: "Google", clientId: "g-id", clientSecret: "g-secret" };
const GITHUB: SocialAuthProvider = { id: "github", label: "GitHub", clientId: "gh-id", clientSecret: "gh-secret" };
const BASE_CONFIG = { deploymentMode: "authenticated", authDisableSignUp: false, authSocialProviders: [] } as unknown as Config;

type FakeAuth = BetterAuthInstance & { __tag: string; __providers: SocialAuthProvider[] };

function makeFakeInstance(tag: string, providers: SocialAuthProvider[]): FakeAuth {
  return {
    __tag: tag,
    __providers: providers,
    api: {
      getSession: async () => ({
        session: { id: `sess-${tag}`, userId: `user-${tag}` },
        user: { id: `user-${tag}`, email: `${tag}@example.com`, name: tag },
      }),
    },
  } as unknown as FakeAuth;
}

function makeFakeHandler(auth: BetterAuthInstance): RequestHandler {
  const fake = auth as FakeAuth;
  return (_req, res) => { res.json({ instance: fake.__tag, providers: fake.__providers.map((p) => p.id) }); };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("createMutableBetterAuthRuntime", () => {
  it("hydrates DB+env providers on init and delegates handler and sessions to active snapshot", async () => {
    let seq = 0;
    const runtime = createMutableBetterAuthRuntime({
      db: {} as Db,
      config: BASE_CONFIG,
      trustedOrigins: ["https://app.example.com"],
      loadEffectiveSocialProviders: async () => [GOOGLE],
      buildInstance: (_db, cfg) => makeFakeInstance(`v${++seq}`, cfg.authSocialProviders),
      buildHandler: makeFakeHandler,
    });

    expect(runtime.getPublicSocialProviders()).toEqual([]);
    expect(await runtime.resolveSessionFromHeaders(new Headers())).toBeNull();

    await runtime.init();

    expect(runtime.getPublicSocialProviders()).toEqual([{ id: "google", label: "Google" }]);
    expect(JSON.stringify(runtime.getPublicSocialProviders())).not.toContain("g-secret");
    expect(await runtime.resolveSessionFromHeaders(new Headers())).toMatchObject({ session: { id: "sess-v1" } });
    expect(await runtime.resolveSession({ headers: {} } as ExpressRequest)).toMatchObject({ user: { id: "user-v1" } });
  });

  it("hot-swaps active handler and public providers across [] -> [google] -> [] without restart", async () => {
    let seq = 0;
    let currentProviders: SocialAuthProvider[] = [];
    const runtime = createMutableBetterAuthRuntime({
      db: {} as Db,
      config: BASE_CONFIG,
      trustedOrigins: [],
      loadEffectiveSocialProviders: async () => currentProviders,
      buildInstance: (_db, cfg) => makeFakeInstance(`v${++seq}`, cfg.authSocialProviders),
      buildHandler: makeFakeHandler,
    });
    await runtime.init();

    const app = express();
    app.get("/api/auth/providers", (_req, res) => res.json({ providers: runtime.getPublicSocialProviders() }));
    app.all("/api/auth/*authPath", runtime.handler);

    expect((await request(app).get("/api/auth/providers")).body).toEqual({ providers: [] });
    expect((await request(app).get("/api/auth/ping")).body).toEqual({ instance: "v1", providers: [] });

    currentProviders = [GOOGLE];
    expect(await runtime.reloadSocialProviders()).toEqual([{ id: "google", label: "Google" }]);
    expect((await request(app).get("/api/auth/providers")).body).toEqual({ providers: [{ id: "google", label: "Google" }] });
    expect((await request(app).get("/api/auth/ping")).body).toEqual({ instance: "v2", providers: ["google"] });

    currentProviders = [];
    expect(await runtime.reloadSocialProviders()).toEqual([]);
    expect((await request(app).get("/api/auth/providers")).body).toEqual({ providers: [] });
    expect((await request(app).get("/api/auth/ping")).body).toEqual({ instance: "v3", providers: [] });
  });

  it("fails closed on reload error, preserves previous runtime, and allows later reloads", async () => {
    let seq = 0;
    let shouldFail = false;
    let currentProviders: SocialAuthProvider[] = [GOOGLE];
    const runtime = createMutableBetterAuthRuntime({
      db: {} as Db,
      config: BASE_CONFIG,
      trustedOrigins: [],
      loadEffectiveSocialProviders: async () => currentProviders,
      buildInstance: (_db, cfg) => {
        if (shouldFail) throw new Error("better-auth build failure");
        return makeFakeInstance(`v${++seq}`, cfg.authSocialProviders);
      },
      buildHandler: makeFakeHandler,
    });
    await runtime.init();

    const app = express();
    app.all("/api/auth/*authPath", runtime.handler);

    shouldFail = true;
    currentProviders = [GITHUB];
    await expect(runtime.reloadSocialProviders()).rejects.toThrow("better-auth build failure");

    expect(runtime.getPublicSocialProviders()).toEqual([{ id: "google", label: "Google" }]);
    expect((await request(app).get("/api/auth/ping")).body).toEqual({ instance: "v1", providers: ["google"] });
    expect(await runtime.resolveSessionFromHeaders(new Headers())).toMatchObject({ session: { id: "sess-v1" } });

    shouldFail = false;
    expect(await runtime.reloadSocialProviders()).toEqual([{ id: "github", label: "GitHub" }]);
    expect((await request(app).get("/api/auth/ping")).body).toEqual({ instance: "v2", providers: ["github"] });
  });

  it("serializes overlapping reloads in strict FIFO order and converges on latest DB state", async () => {
    let seq = 0;
    let loadCall = 0;
    const trace: string[] = [];
    const gates = [makeDeferred<SocialAuthProvider[]>(), makeDeferred<SocialAuthProvider[]>(), makeDeferred<SocialAuthProvider[]>()];
    const runtime = createMutableBetterAuthRuntime({
      db: {} as Db,
      config: BASE_CONFIG,
      trustedOrigins: [],
      loadEffectiveSocialProviders: async () => {
        const idx = loadCall++;
        if (idx === 0) return [];
        trace.push(`start-${idx}`);
        const providers = await gates[idx - 1]!.promise;
        trace.push(`end-${idx}`);
        return providers;
      },
      buildInstance: (_db, cfg) => makeFakeInstance(`v${++seq}`, cfg.authSocialProviders),
      buildHandler: makeFakeHandler,
    });
    await runtime.init();

    const r1 = runtime.reloadSocialProviders();
    const r2 = runtime.reloadSocialProviders();
    const r3 = runtime.reloadSocialProviders();

    await Promise.resolve();
    expect(trace).toEqual(["start-1"]);

    gates[2]!.resolve([GITHUB]);
    gates[1]!.resolve([GOOGLE, GITHUB]);
    await Promise.resolve();
    expect(trace).toEqual(["start-1"]);

    gates[0]!.resolve([GOOGLE]);
    await Promise.all([r1, r2, r3]);

    expect(trace).toEqual(["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
    expect(runtime.getPublicSocialProviders()).toEqual([{ id: "github", label: "GitHub" }]);
  });
});

describe("PATCH /instance/settings/general socialAuth hook & audit redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInstanceSettingsService.listCompanyIds.mockResolvedValue(["company-1"]);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("invokes onSocialAuthChanged after updateGeneral and redacts clientSecret in audit logs", async () => {
    const order: string[] = [];
    const onSocialAuthChanged = vi.fn(async () => { order.push("onSocialAuthChanged"); });
    mockInstanceSettingsService.updateGeneral.mockImplementation(async () => {
      order.push("updateGeneral");
      return {
        id: "instance-settings-1",
        general: {
          censorUsernameInLogs: false,
          socialAuth: { google: { enabled: true, clientId: "google-id-1", clientSecretConfigured: true, source: "saved" } },
        },
      };
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = { type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true }; next(); });
    app.use("/api", instanceSettingsRoutes({} as Db, { onSocialAuthChanged }));
    app.use(errorHandler);

    const secret = "plaintext-google-secret-value";
    const res = await request(app).patch("/api/instance/settings/general")
      .send({ socialAuth: { google: { enabled: true, clientId: "google-id-1", clientSecret: secret } } });

    expect(res.status).toBe(200);
    expect(onSocialAuthChanged).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["updateGeneral", "onSocialAuthChanged"]);
    expect(mockLogActivity).toHaveBeenCalledTimes(1);
    const activityInput = mockLogActivity.mock.calls[0]![1] as Record<string, unknown>;
    expect(JSON.stringify(activityInput)).not.toContain(secret);
    expect(activityInput.details).toMatchObject({
      changedKeys: ["socialAuth"],
      socialAuthPatch: { google: { enabled: true, clientId: "google-id-1", clientSecret: "[REDACTED]" } },
    });

    const nonSocialRes = await request(app).patch("/api/instance/settings/general").send({ censorUsernameInLogs: true });
    expect(nonSocialRes.status).toBe(200);
    expect(onSocialAuthChanged).toHaveBeenCalledTimes(1);
  });
});
