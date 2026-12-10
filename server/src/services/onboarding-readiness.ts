import type { Db } from "@paperwork/db";
import { instanceSettings, invites } from "@paperwork/db";
import type { DeploymentMode } from "@paperwork/shared";
import { readPaperworkEnv } from "@paperwork/shared/env-compat";
import { findServerAdapter } from "../adapters/registry.js";
import {
  buildHumanJoinPreflightChecks, compareRequestOrigin, summarizeInstanceInvites,
  type HumanJoinPreflightCheck, type InviteStateSummary, type RequestOriginComparison,
} from "./onboarding-diagnostics-helpers.js";

type EnvLike = Readonly<Record<string, string | undefined>>;

export interface OnboardingReadinessAdapterStatus { registered: boolean; envReady: boolean; hint?: string }

export interface OnboardingReadinessSnapshot {
  ok: boolean;
  deploymentMode: DeploymentMode;
  httpsOk: boolean;
  originMismatch: boolean;
  origin: RequestOriginComparison;
  hasEmailDelivery: boolean;
  hasSocialAuth: boolean;
  adapters: Record<string, OnboardingReadinessAdapterStatus>;
  inviteSummary: InviteStateSummary;
  invites: InviteStateSummary;
  checks: HumanJoinPreflightCheck[];
  nextSteps: string[];
}

const LOCAL_ADAPTER_AUTH_ENV = {
  claude_local: ["ANTHROPIC_API_KEY"],
  codex_local: ["OPENAI_API_KEY"],
  pi_local: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"],
  devin_local: ["DEVIN_API_KEY"],
  commandcode_local: ["COMMAND_CODE_API_KEY"],
} as const;
const SOCIAL_PROVIDERS = ["google", "github", "microsoft", "kakao", "naver"] as const;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function paperworkEnv(key: string, env: EnvLike): string | undefined {
  return readPaperworkEnv(key, undefined, env)?.trim() || undefined;
}
function resolvePublicBaseUrl(env: EnvLike): string | undefined {
  return paperworkEnv("PAPERWORK_PUBLIC_URL", env) ??
    paperworkEnv("PAPERWORK_AUTH_PUBLIC_BASE_URL", env) ??
    (nonEmpty(env.BETTER_AUTH_URL) ? env.BETTER_AUTH_URL.trim() : undefined) ??
    (nonEmpty(env.BETTER_AUTH_BASE_URL) ? env.BETTER_AUTH_BASE_URL.trim() : undefined);
}

export function hasEmailDeliveryConfig(env: EnvLike = process.env): boolean {
  return Boolean(paperworkEnv("PAPERWORK_SMTP_HOST", env) && paperworkEnv("PAPERWORK_SMTP_FROM", env));
}
function hasSocialEnvProvider(env: EnvLike, provider: string): boolean {
  const key = provider.toUpperCase();
  return Boolean(
    paperworkEnv(`PAPERWORK_AUTH_${key}_CLIENT_ID`, env) &&
    paperworkEnv(`PAPERWORK_AUTH_${key}_CLIENT_SECRET`, env),
  );
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasSocialAuthConfig(storedGeneral: unknown, env: EnvLike = process.env): boolean {
  const stored = isRecord(storedGeneral) && isRecord(storedGeneral.socialAuth) ? storedGeneral.socialAuth : {};
  for (const provider of SOCIAL_PROVIDERS) {
    const entry = stored[provider];
    if (isRecord(entry) && typeof entry.enabled === "boolean") {
      const secret = entry.clientSecretEncrypted;
      if (entry.enabled && nonEmpty(entry.clientId) && isRecord(secret) && isRecord(secret.material)) return true;
      continue;
    }
    if (hasSocialEnvProvider(env, provider)) return true;
  }
  return Boolean(
    paperworkEnv("PAPERWORK_AUTH_OIDC_CLIENT_ID", env) &&
    paperworkEnv("PAPERWORK_AUTH_OIDC_CLIENT_SECRET", env),
  );
}
export function computeOnboardingHints(storedGeneral: unknown, env: EnvLike = process.env) {
  return { hasEmailDelivery: hasEmailDeliveryConfig(env), hasSocialAuth: hasSocialAuthConfig(storedGeneral, env) };
}

async function readInstanceSettingsGeneral(db?: Db): Promise<{ available: boolean; general?: unknown }> {
  if (!db) return { available: false };
  try {
    const rows = await db.select({ general: instanceSettings.general }).from(instanceSettings).limit(1);
    return { available: true, general: rows[0]?.general };
  } catch {
    return { available: false };
  }
}
async function readInviteStateRows(db?: Db) {
  if (!db) return { available: false, rows: [] };
  try {
    const rows = await db
      .select({ expiresAt: invites.expiresAt, revokedAt: invites.revokedAt, acceptedAt: invites.acceptedAt })
      .from(invites);
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] };
  }
}
export async function getOnboardingHints(db?: Db, env: EnvLike = process.env) {
  const settings = await readInstanceSettingsGeneral(db);
  return computeOnboardingHints(settings.general, env);
}

function buildAdapterReadiness(env: EnvLike): Record<string, OnboardingReadinessAdapterStatus> {
  return Object.fromEntries(Object.entries(LOCAL_ADAPTER_AUTH_ENV).map(([type, envKeys]) => {
    const envReady = envKeys.some((key) => nonEmpty(env[key]));
    const hint = `No ${envKeys.join("/")} credential is visible; interactive CLI authentication is not probed during GET.`;
    return [type, { registered: findServerAdapter(type) !== null, envReady, ...(envReady ? {} : { hint }) }];
  }));
}

export async function buildOnboardingReadiness(input: {
  db?: Db;
  deploymentMode: DeploymentMode;
  reqHeaders: Record<string, unknown>;
  env?: EnvLike;
}): Promise<OnboardingReadinessSnapshot> {
  const env = input.env ?? process.env;
  const [settings, inviteData] = await Promise.all([
    readInstanceSettingsGeneral(input.db), readInviteStateRows(input.db),
  ]);
  const hints = computeOnboardingHints(settings.general, env);
  const originCheck = compareRequestOrigin(input.reqHeaders, resolvePublicBaseUrl(env));
  const httpsOrigin = originCheck.detectedOrigin ?? originCheck.expectedOrigin;
  const inviteSummary = summarizeInstanceInvites(inviteData.rows);
  const checks = buildHumanJoinPreflightChecks({ deploymentMode: input.deploymentMode, originCheck, ...hints });
  if (!settings.available || !inviteData.available) {
    checks.push({
      code: "database_diagnostics",
      level: "warn",
      message: "Database-backed onboarding diagnostics are unavailable",
      hint: "Check database connectivity; invite counts and saved social-auth settings are read-only diagnostics.",
    });
  }
  const nextSteps = Array.from(new Set(
    checks.filter((check) => check.level !== "pass").map((check) => check.hint ?? check.message),
  ));
  return {
    ok: true,
    deploymentMode: input.deploymentMode,
    httpsOk: httpsOrigin?.startsWith("https:") === true,
    originMismatch: originCheck.expectedOrigin !== null && !originCheck.matches,
    origin: originCheck,
    ...hints,
    adapters: buildAdapterReadiness(env),
    inviteSummary,
    invites: inviteSummary,
    checks,
    nextSteps,
  };
}
