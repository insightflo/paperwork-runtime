import type { Request as ExpressRequest, RequestHandler } from "express";
import type { Db } from "@paperwork/db";
import type { Config } from "../config.js";
import { logger } from "../middleware/logger.js";
import {
  createBetterAuthHandler,
  createBetterAuthInstance,
  resolveBetterAuthSession,
  resolveBetterAuthSessionFromHeaders,
  type BetterAuthSessionResult,
} from "./better-auth.js";
import {
  toPublicSocialAuthProviders,
  type PublicSocialAuthProvider,
  type SocialAuthProvider,
} from "./social-providers.js";

export type BetterAuthInstance = ReturnType<typeof createBetterAuthInstance>;

export type MutableBetterAuthRuntimeOptions = {
  db: Db;
  config: Config;
  trustedOrigins: string[];
  loadEffectiveSocialProviders: () => Promise<SocialAuthProvider[]>;
  buildInstance?: (db: Db, config: Config, trustedOrigins: string[]) => BetterAuthInstance;
  buildHandler?: (auth: BetterAuthInstance) => RequestHandler;
};

export type MutableBetterAuthRuntime = {
  init: () => Promise<void>;
  reloadSocialProviders: () => Promise<readonly PublicSocialAuthProvider[]>;
  handler: RequestHandler;
  resolveSession: (req: ExpressRequest) => Promise<BetterAuthSessionResult | null>;
  resolveSessionFromHeaders: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
  getPublicSocialProviders: () => readonly PublicSocialAuthProvider[];
};

type RuntimeSnapshot = {
  auth: BetterAuthInstance;
  handler: RequestHandler;
  providers: readonly SocialAuthProvider[];
  publicProviders: readonly PublicSocialAuthProvider[];
};

export function createMutableBetterAuthRuntime(
  opts: MutableBetterAuthRuntimeOptions,
): MutableBetterAuthRuntime {
  const trustedOrigins = [...opts.trustedOrigins];
  const buildInstance = opts.buildInstance ?? createBetterAuthInstance;
  const buildHandler = opts.buildHandler ?? createBetterAuthHandler;

  let active: RuntimeSnapshot | null = null;
  let reloadQueue: Promise<void> = Promise.resolve();

  function buildSnapshot(providers: readonly SocialAuthProvider[]): RuntimeSnapshot {
    const clonedProviders = providers.map((provider) => ({ ...provider }));
    const effectiveConfig: Config = {
      ...opts.config,
      authSocialProviders: clonedProviders,
    };
    const auth = buildInstance(opts.db, effectiveConfig, [...trustedOrigins]);
    const handler = buildHandler(auth);
    const publicProviders = Object.freeze(
      toPublicSocialAuthProviders(clonedProviders).map((provider) => Object.freeze({ ...provider })),
    );
    return {
      auth,
      handler,
      providers: Object.freeze(clonedProviders),
      publicProviders,
    };
  }

  function enqueueSerialized<T>(task: () => Promise<T>): Promise<T> {
    const run = reloadQueue.then(task, task);
    reloadQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function hydrateAndSwap(phase: "init" | "reload"): Promise<readonly PublicSocialAuthProvider[]> {
    return enqueueSerialized(async () => {
      try {
        const providers = await opts.loadEffectiveSocialProviders();
        const nextSnapshot = buildSnapshot(providers);
        active = nextSnapshot;
        return nextSnapshot.publicProviders;
      } catch (err) {
        logger.error(
          { err, phase, hasPreviousRuntime: active !== null },
          phase === "init"
            ? "Failed to initialize Better Auth runtime"
            : "Failed to reload Better Auth social providers; keeping previous active runtime",
        );
        throw err;
      }
    });
  }

  const handler: RequestHandler = (req, res, next) => {
    const snapshot = active;
    if (!snapshot) {
      next(new Error("Better Auth runtime is not initialized"));
      return;
    }
    snapshot.handler(req, res, next);
  };

  const resolveSession = async (req: ExpressRequest): Promise<BetterAuthSessionResult | null> => {
    const snapshot = active;
    if (!snapshot) return null;
    return resolveBetterAuthSession(snapshot.auth, req);
  };

  const resolveSessionFromHeaders = async (headers: Headers): Promise<BetterAuthSessionResult | null> => {
    const snapshot = active;
    if (!snapshot) return null;
    return resolveBetterAuthSessionFromHeaders(snapshot.auth, headers);
  };

  const getPublicSocialProviders = (): readonly PublicSocialAuthProvider[] =>
    active?.publicProviders ?? [];

  return {
    init: async () => {
      await hydrateAndSwap("init");
    },
    reloadSocialProviders: () => hydrateAndSwap("reload"),
    handler,
    resolveSession,
    resolveSessionFromHeaders,
    getPublicSocialProviders,
  };
}
