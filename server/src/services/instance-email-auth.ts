import type {
  InstanceAuthMethodsPatch, InstanceAuthMethodsSettings, InstanceEmailDeliveryConfig,
  InstanceEmailDeliveryPatch, InstanceEmailDeliverySource, InstanceGeneralSettings,
} from "@paperwork/shared/types/instance";
import { readSmtpConfigFromEnv, type SmtpConfig } from "../auth/smtp-mailer.js";
import type { SocialAuthProvider } from "../auth/social-providers.js";
import { badRequest } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import type { StoredSecretVersionMaterial } from "../secrets/types.js";
import { hasEncryptedMaterial, resolveEffectiveSocialAuthProviders } from "./instance-social-auth.js";

export type StoredEmailDeliverySettings = {
  enabled: boolean; host?: string | null; port: number; secure: boolean;
  from?: string | null; user?: string | null;
  passwordEncrypted?: { material: StoredSecretVersionMaterial };
};
export type EffectiveEmailDelivery = {
  smtpConfig: SmtpConfig | null | undefined; source: InstanceEmailDeliverySource;
  decryptFailed: boolean; passwordResetAvailable: boolean;
};
export type EffectiveInstanceAuthConfig = {
  socialProviders: SocialAuthProvider[]; emailDelivery: EffectiveEmailDelivery; authMethods: InstanceAuthMethodsSettings;
};
export type EmailAuthLogger = { warn: (obj: Record<string, unknown>, msg: string) => void };
type EnvLike = Readonly<Record<string, string | undefined>>;
type SmtpTuple = { host: string; port: number; secure: boolean; user: string };

const PASSWORD_REENTRY_MSG =
  "SMTP password is required when authentication user is configured; re-enter password after changing host, port, TLS, or user";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const cleanString = (value: unknown, noSpaces = false): string | undefined => {
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) return undefined;
  const trimmed = value.trim();
  return !trimmed || (noSpaces && /\s/.test(trimmed)) ? undefined : trimmed;
};
const validPort = (value: unknown, secure: boolean) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : secure ? 465 : 587;
const bindingTuple = (i: { host?: string | null; port: number; secure: boolean; user?: string | null }): SmtpTuple => ({
  host: (cleanString(i.host, true) ?? "").toLowerCase(), port: i.port, secure: i.secure, user: cleanString(i.user) ?? "",
});
const tuplesMatch = (a: SmtpTuple, b: SmtpTuple) =>
  a.host === b.host && a.port === b.port && a.secure === b.secure && a.user === b.user;

function mergeSmtpFields(existing: StoredEmailDeliverySettings | undefined, patch: InstanceEmailDeliveryPatch) {
  const secure = patch.secure ?? existing?.secure ?? false;
  const port = patch.port ?? existing?.port ?? (secure ? 465 : 587);
  const enabled = patch.enabled ?? existing?.enabled ?? false;
  const host = patch.host !== undefined ? cleanString(patch.host, true) : existing?.host ?? undefined;
  const from = patch.from !== undefined ? cleanString(patch.from) : existing?.from ?? undefined;
  const user = patch.user !== undefined ? cleanString(patch.user) : existing?.user ?? undefined;
  if (patch.host !== undefined && patch.host !== null && patch.host.trim() !== "" && !host) throw badRequest("Invalid SMTP host");
  const canReusePassword = existing !== undefined && hasEncryptedMaterial(existing.passwordEncrypted) &&
    tuplesMatch(bindingTuple(existing), bindingTuple({ host, port, secure, user }));
  return { enabled, host, port, secure, from, user, canReusePassword };
}

export function hasPasswordResetWebhook(environment: EnvLike = process.env): boolean {
  const raw = environment.PAPERWORK_AUTH_RESET_WEBHOOK_URL?.trim()
    ? environment.PAPERWORK_AUTH_RESET_WEBHOOK_URL : environment.PAPERCLIP_AUTH_RESET_WEBHOOK_URL;
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  try { const { protocol } = new URL(trimmed); return protocol === "http:" || protocol === "https:"; }
  catch { return false; }
}

export function normalizeStoredEmailDelivery(raw: unknown): StoredEmailDeliverySettings | undefined {
  if (!isRecord(raw) || typeof raw.enabled !== "boolean") return undefined;
  const secure = raw.secure === true;
  const host = cleanString(raw.host, true), from = cleanString(raw.from), user = cleanString(raw.user);
  return {
    enabled: raw.enabled, port: validPort(raw.port, secure), secure,
    ...(host ? { host } : {}), ...(from ? { from } : {}), ...(user ? { user } : {}),
    ...(hasEncryptedMaterial(raw.passwordEncrypted) ? { passwordEncrypted: { material: { ...raw.passwordEncrypted.material } } } : {}),
  };
}

export function normalizeStoredAuthMethods(raw: unknown): InstanceAuthMethodsSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const ep = isRecord(raw.emailPassword) && typeof raw.emailPassword.enabled === "boolean" ? raw.emailPassword.enabled : undefined;
  const eo = isRecord(raw.emailOtp) && typeof raw.emailOtp.enabled === "boolean" ? raw.emailOtp.enabled : undefined;
  return ep === undefined && eo === undefined ? undefined : { emailPassword: { enabled: ep ?? true }, emailOtp: { enabled: eo ?? false } };
}

export function projectPublicEmailDelivery(stored: unknown, environment: EnvLike = process.env): InstanceEmailDeliveryConfig {
  const saved = normalizeStoredEmailDelivery(stored);
  if (saved) {
    return { enabled: saved.enabled, host: saved.host ?? null, port: saved.port, secure: saved.secure,
      from: saved.from ?? null, user: saved.user ?? null, passwordConfigured: hasEncryptedMaterial(saved.passwordEncrypted), source: "saved" };
  }
  const env = readSmtpConfigFromEnv(environment);
  if (env) {
    return { enabled: true, host: env.host, port: env.port, secure: env.secure === true,
      from: env.from, user: env.user ?? null, passwordConfigured: Boolean(env.pass), source: "env" };
  }
  return { enabled: false, host: null, port: 587, secure: false, from: null, user: null, passwordConfigured: false, source: "none" };
}

export function projectPublicAuthMethods(stored: unknown): InstanceAuthMethodsSettings {
  const normalized = normalizeStoredAuthMethods(stored);
  return { emailPassword: { enabled: normalized?.emailPassword.enabled ?? true }, emailOtp: { enabled: normalized?.emailOtp.enabled ?? false } };
}

export async function applyEmailDeliveryPatch(
  currentStored: unknown, patch: InstanceEmailDeliveryPatch | null,
): Promise<StoredEmailDeliverySettings | undefined> {
  if (patch === null) return undefined;
  const existing = normalizeStoredEmailDelivery(currentStored);
  const { enabled, host, port, secure, from, user, canReusePassword } = mergeSmtpFields(existing, patch);
  let passwordEncrypted: { material: StoredSecretVersionMaterial } | undefined;
  if (patch.password === undefined) passwordEncrypted = canReusePassword ? existing!.passwordEncrypted : undefined;
  else if (patch.password !== null && patch.password.trim().length > 0) {
    passwordEncrypted = { material: (await localEncryptedProvider.createVersion({ value: patch.password, externalRef: null })).material };
  }
  if (enabled && (!host || !from)) throw badRequest("SMTP host and from address are required when email delivery is enabled");
  if (enabled && user && !passwordEncrypted) throw badRequest(PASSWORD_REENTRY_MSG);
  return {
    enabled, port, secure, ...(host ? { host } : {}), ...(from ? { from } : {}), ...(user ? { user } : {}),
    ...(passwordEncrypted ? { passwordEncrypted } : {}),
  };
}

export function applyAuthMethodsPatch(currentStored: unknown, patch: InstanceAuthMethodsPatch): InstanceAuthMethodsSettings {
  const current = projectPublicAuthMethods(currentStored);
  return {
    emailPassword: { enabled: patch.emailPassword?.enabled ?? current.emailPassword.enabled },
    emailOtp: { enabled: patch.emailOtp?.enabled ?? current.emailOtp.enabled },
  };
}

export async function resolveEffectiveEmailDelivery(
  storedRaw: unknown, environment: EnvLike = process.env, log: EmailAuthLogger = logger,
): Promise<EffectiveEmailDelivery> {
  const passwordResetAvailable = hasPasswordResetWebhook(environment);
  if (!isRecord(storedRaw) || typeof storedRaw.enabled !== "boolean") {
    const envConfig = readSmtpConfigFromEnv(environment);
    return envConfig
      ? { smtpConfig: envConfig, source: "env", decryptFailed: false, passwordResetAvailable: true }
      : { smtpConfig: undefined, source: "none", decryptFailed: false, passwordResetAvailable };
  }
  if (storedRaw.enabled === false) return { smtpConfig: null, source: "none", decryptFailed: false, passwordResetAvailable };
  const rawPwd = storedRaw.passwordEncrypted;
  if (rawPwd !== undefined && rawPwd !== null && !hasEncryptedMaterial(rawPwd)) {
    log.warn({ reason: "malformed_password_material" }, "Saved SMTP password material is malformed; disabling email delivery fail-closed");
    return { smtpConfig: null, source: "none", decryptFailed: true, passwordResetAvailable };
  }
  const saved = normalizeStoredEmailDelivery(storedRaw);
  if (!saved?.host || !saved.from) return { smtpConfig: null, source: "none", decryptFailed: false, passwordResetAvailable };
  if (hasEncryptedMaterial(saved.passwordEncrypted)) {
    try {
      const pass = await localEncryptedProvider.resolveVersion({ material: saved.passwordEncrypted.material, externalRef: null });
      return {
        smtpConfig: { host: saved.host, port: saved.port, secure: saved.secure, from: saved.from, ...(saved.user ? { user: saved.user } : {}), pass },
        source: "saved", decryptFailed: false, passwordResetAvailable: true,
      };
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : "decrypt_error" }, "Failed to decrypt saved SMTP password; disabling email delivery fail-closed");
      return { smtpConfig: null, source: "none", decryptFailed: true, passwordResetAvailable };
    }
  }
  if (saved.user) return { smtpConfig: null, source: "none", decryptFailed: false, passwordResetAvailable };
  return { smtpConfig: { host: saved.host, port: saved.port, secure: saved.secure, from: saved.from }, source: "saved", decryptFailed: false, passwordResetAvailable: true };
}

export async function resolveDraftSmtpConfigForTest(
  storedRaw: unknown, draft?: InstanceEmailDeliveryPatch, environment: EnvLike = process.env, log: EmailAuthLogger = logger,
): Promise<SmtpConfig> {
  if (draft === undefined) {
    const effective = await resolveEffectiveEmailDelivery(storedRaw, environment, log);
    if (!effective.smtpConfig) {
      throw badRequest(effective.decryptFailed ? "Saved SMTP password could not be decrypted; re-enter SMTP password" : "SMTP email delivery is not configured");
    }
    return effective.smtpConfig;
  }
  const existing = normalizeStoredEmailDelivery(storedRaw);
  const { host, port, secure, from, user, canReusePassword } = mergeSmtpFields(existing, draft);
  if (!host || !from) throw badRequest("SMTP host and from address are required to send a test email");
  let pass: string | undefined;
  if (typeof draft.password === "string" && draft.password.trim().length > 0) pass = draft.password;
  else if (draft.password === undefined && canReusePassword && existing?.passwordEncrypted) {
    try { pass = await localEncryptedProvider.resolveVersion({ material: existing.passwordEncrypted.material, externalRef: null }); }
    catch { throw badRequest("Saved SMTP password could not be decrypted; re-enter SMTP password"); }
  }
  if (user && !pass) throw badRequest(PASSWORD_REENTRY_MSG);
  return { host, port, secure, from, ...(user ? { user } : {}), ...(pass ? { pass } : {}) };
}

export async function resolveEffectiveAuthConfigFromGeneral(
  general: unknown, environment: EnvLike = process.env, log: EmailAuthLogger = logger,
): Promise<EffectiveInstanceAuthConfig> {
  const source = isRecord(general) ? general : {};
  const [socialProviders, emailDelivery] = await Promise.all([
    resolveEffectiveSocialAuthProviders(source.socialAuth, environment),
    resolveEffectiveEmailDelivery(source.emailDelivery, environment, log),
  ]);
  const configured = projectPublicAuthMethods(source.authMethods);
  return {
    socialProviders, emailDelivery,
    authMethods: { emailPassword: { enabled: configured.emailPassword.enabled }, emailOtp: { enabled: configured.emailOtp.enabled && Boolean(emailDelivery.smtpConfig) } },
  };
}

export async function assertAuthConfigNotLockedOut(input: {
  nextSocialAuthRaw: unknown; nextEmailDeliveryRaw: unknown; nextAuthMethods: InstanceAuthMethodsSettings;
  environment?: EnvLike; log?: EmailAuthLogger;
}): Promise<void> {
  const env = input.environment ?? process.env;
  const [socialProviders, emailDelivery] = await Promise.all([
    resolveEffectiveSocialAuthProviders(input.nextSocialAuthRaw, env),
    resolveEffectiveEmailDelivery(input.nextEmailDeliveryRaw, env, input.log),
  ]);
  const hasSmtp = Boolean(emailDelivery.smtpConfig);
  if (input.nextAuthMethods.emailOtp.enabled && !hasSmtp) throw badRequest("Email verification code (OTP) login requires an active SMTP email delivery configuration");
  const usable = (input.nextAuthMethods.emailPassword.enabled ? 1 : 0) + (input.nextAuthMethods.emailOtp.enabled && hasSmtp ? 1 : 0) + (socialProviders.length > 0 ? 1 : 0);
  if (usable === 0) throw badRequest("At least one working sign-in method must remain enabled");
}

export async function applyInstanceEmailAuthPatches(input: {
  currentGeneralRaw: Record<string, unknown>; nextGeneral: Record<string, unknown>;
  patchSocialAuth?: unknown; patchEmailDelivery?: InstanceEmailDeliveryPatch | null; patchAuthMethods?: InstanceAuthMethodsPatch;
}): Promise<void> {
  if (input.patchEmailDelivery !== undefined) {
    const nextEmail = await applyEmailDeliveryPatch(input.currentGeneralRaw.emailDelivery, input.patchEmailDelivery);
    if (nextEmail) input.nextGeneral.emailDelivery = nextEmail;
    else delete input.nextGeneral.emailDelivery;
  }
  if (input.patchAuthMethods !== undefined) input.nextGeneral.authMethods = applyAuthMethodsPatch(input.currentGeneralRaw.authMethods, input.patchAuthMethods);
  if (input.patchSocialAuth !== undefined || input.patchEmailDelivery !== undefined || input.patchAuthMethods !== undefined) {
    await assertAuthConfigNotLockedOut({
      nextSocialAuthRaw: input.nextGeneral.socialAuth,
      nextEmailDeliveryRaw: input.patchEmailDelivery !== undefined ? input.nextGeneral.emailDelivery : input.currentGeneralRaw.emailDelivery,
      nextAuthMethods: projectPublicAuthMethods(input.nextGeneral.authMethods),
    });
  }
}

const redactField = (v: string | null | undefined) => (typeof v === "string" && v.trim().length > 0 ? "[REDACTED]" : v);

export function redactEmailAuthPatchForAudit<T extends { emailDelivery?: InstanceEmailDeliveryPatch | null }>(patch: T): T {
  if (!patch.emailDelivery) return { ...patch };
  const e = patch.emailDelivery;
  return { ...patch, emailDelivery: { ...e,
    ...(e.host !== undefined ? { host: redactField(e.host) } : {}), ...(e.from !== undefined ? { from: redactField(e.from) } : {}),
    ...(e.user !== undefined ? { user: redactField(e.user) } : {}), ...(e.password !== undefined ? { password: redactField(e.password) } : {}),
  } };
}

export function redactGeneralForCrossTenantActivityLog(
  general: InstanceGeneralSettings,
): Omit<InstanceGeneralSettings, "emailDelivery"> & { emailDelivery?: Omit<InstanceEmailDeliveryConfig, "host" | "user" | "from"> } {
  if (!general.emailDelivery) return { ...general };
  const { enabled, port, secure, passwordConfigured, source } = general.emailDelivery;
  return { ...general, emailDelivery: { enabled, port, secure, passwordConfigured, source } };
}
