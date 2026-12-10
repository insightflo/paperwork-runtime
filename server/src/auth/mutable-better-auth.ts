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
  type CreateBetterAuthInstanceOptions,
} from "./better-auth.js";
import {
  toPublicSocialAuthProviders,
  type PublicSocialAuthProvider,
  type SocialAuthProvider,
} from "./social-providers.js";
import type { SmtpConfig } from "./smtp-mailer.js";

export type BetterAuthInstance = ReturnType<typeof createBetterAuthInstance>;

export type EffectiveRuntimeAuthConfig = {
  socialProviders: readonly SocialAuthProvider[];
  emailDelivery?: {
    smtpConfig?: SmtpConfig | null;
    passwordResetAvailable?: boolean;
  };
  authMethods?: {
    emailPassword?: { enabled?: boolean };
    emailOtp?: { enabled?: boolean };
  };
};

export type AuthMethodsCapabilities = { emailPassword: boolean; emailOtp: boolean; passwordResetAvailable: boolean };
export type PublicAuthCapabilities = { providers: readonly PublicSocialAuthProvider[]; methods: AuthMethodsCapabilities };

type LoadEffectiveSocialProviders = () => Promise<SocialAuthProvider[]>;
type LoadEffectiveAuthConfig = () => Promise<EffectiveRuntimeAuthConfig>;

type MutableBetterAuthRuntimeBaseOptions = {
  db: Db;
  config: Config;
  trustedOrigins: string[];
  buildInstance?: (
    db: Db,
    config: Config,
    trustedOrigins: string[],
    options?: CreateBetterAuthInstanceOptions,
  ) => BetterAuthInstance;
  buildHandler?: (auth: BetterAuthInstance) => RequestHandler;
};

export type MutableBetterAuthRuntimeOptions = MutableBetterAuthRuntimeBaseOptions & (
  | { loadEffectiveSocialProviders: LoadEffectiveSocialProviders; loadEffectiveAuthConfig?: LoadEffectiveAuthConfig }
  | { loadEffectiveAuthConfig: LoadEffectiveAuthConfig; loadEffectiveSocialProviders?: LoadEffectiveSocialProviders });

export type MutableBetterAuthRuntime = {
  init: () => Promise<void>;
  reloadSocialProviders: () => Promise<readonly PublicSocialAuthProvider[]>;
  handler: RequestHandler;
  resolveSession: (req: ExpressRequest) => Promise<BetterAuthSessionResult | null>;
  resolveSessionFromHeaders: (headers: Headers) => Promise<BetterAuthSessionResult | null>;
  getPublicSocialProviders: () => readonly PublicSocialAuthProvider[];
  getPublicAuthCapabilities: () => PublicAuthCapabilities;
};

type NormalizedRuntimeAuthConfig = {
  providers: readonly SocialAuthProvider[];
  smtpConfig: SmtpConfig | null | undefined;
  methods: AuthMethodsCapabilities;
  emergencyFallback: boolean;
};

type RuntimeSnapshot = {
  auth: BetterAuthInstance;
  handler: RequestHandler;
  providers: readonly SocialAuthProvider[];
  publicProviders: readonly PublicSocialAuthProvider[];
  methods: AuthMethodsCapabilities;
};

const DEFAULT_METHODS: AuthMethodsCapabilities = Object.freeze({
  emailPassword: true,
  emailOtp: false,
  passwordResetAvailable: false,
});

function normalizeEffectiveAuthConfig(input: EffectiveRuntimeAuthConfig): NormalizedRuntimeAuthConfig {
  const providers = input.socialProviders.map((provider) => ({ ...provider }));
  const smtpConfig = input.emailDelivery?.smtpConfig;
  const emailPasswordConfigured = input.authMethods?.emailPassword?.enabled ?? true;
  const emailOtpConfigured = input.authMethods?.emailOtp?.enabled ?? false;
  const emailOtp = emailOtpConfigured && Boolean(smtpConfig);
  let emailPassword = emailPasswordConfigured;
  const emergencyFallback = !emailPassword && !emailOtp && providers.length === 0;
  if (emergencyFallback) emailPassword = true;

  return {
    providers,
    smtpConfig,
    methods: Object.freeze({
      emailPassword,
      emailOtp,
      passwordResetAvailable: input.emailDelivery?.passwordResetAvailable ?? false,
    }),
    emergencyFallback,
  };
}

export function createMutableBetterAuthRuntime(
  opts: MutableBetterAuthRuntimeOptions,
): MutableBetterAuthRuntime {
  const trustedOrigins = [...opts.trustedOrigins];
  const buildInstance = opts.buildInstance ?? createBetterAuthInstance;
  const buildHandler = opts.buildHandler ?? createBetterAuthHandler;

  let active: RuntimeSnapshot | null = null;
  let reloadQueue: Promise<void> = Promise.resolve();

  async function loadEffectiveConfig(): Promise<NormalizedRuntimeAuthConfig> {
    if (opts.loadEffectiveAuthConfig) return normalizeEffectiveAuthConfig(await opts.loadEffectiveAuthConfig());
    if (!opts.loadEffectiveSocialProviders) throw new Error("No effective auth configuration loader is configured");
    return normalizeEffectiveAuthConfig({ socialProviders: await opts.loadEffectiveSocialProviders() });
  }

  function buildSnapshot(effective: NormalizedRuntimeAuthConfig): RuntimeSnapshot {
    const clonedProviders = effective.providers.map((provider) => ({ ...provider }));
    const effectiveConfig: Config = {
      ...opts.config,
      authSocialProviders: clonedProviders,
    };
    if (effective.emergencyFallback) {
      logger.warn({ event: "auth_lockout_emergency_fallback" }, "auth_lockout_emergency_fallback");
    }
    const auth = buildInstance(opts.db, effectiveConfig, [...trustedOrigins], {
      emailDelivery: { smtpConfig: effective.smtpConfig },
      authMethods: {
        emailPasswordEnabled: effective.methods.emailPassword,
        emailOtpEnabled: effective.methods.emailOtp,
      },
    });
    const handler = buildHandler(auth);
    const publicProviders = Object.freeze(
      toPublicSocialAuthProviders(clonedProviders).map((provider) => Object.freeze({ ...provider })),
    );
    return {
      auth,
      handler,
      providers: Object.freeze(clonedProviders),
      publicProviders,
      methods: effective.methods,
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
        const effective = await loadEffectiveConfig();
        const nextSnapshot = buildSnapshot(effective);
        active = nextSnapshot;
        return nextSnapshot.publicProviders;
      } catch (err) {
        logger.error(
          { err, phase, hasPreviousRuntime: active !== null },
          phase === "init"
            ? "Failed to initialize Better Auth runtime"
            : "Failed to reload Better Auth configuration; keeping previous active runtime",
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
    return snapshot ? resolveBetterAuthSessionFromHeaders(snapshot.auth, headers) : null;
  };

  const getPublicSocialProviders = (): readonly PublicSocialAuthProvider[] =>
    active?.publicProviders ?? [];

  const getPublicAuthCapabilities = (): PublicAuthCapabilities => ({
    providers: active?.publicProviders ?? [],
    methods: active?.methods ?? DEFAULT_METHODS,
  });

  return {
    init: async () => {
      await hydrateAndSwap("init");
    },
    reloadSocialProviders: () => hydrateAndSwap("reload"),
    handler,
    resolveSession,
    resolveSessionFromHeaders,
    getPublicSocialProviders,
    getPublicAuthCapabilities,
  };
}
