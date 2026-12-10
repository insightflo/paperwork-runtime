import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceSettings, type Db } from "@paperwork/db";
import { instanceGeneralSettingsSchema, patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { patchEmailDeliverySchema, testEmailDeliverySchema } from "@paperwork/shared/validators/instance";
import { HttpError } from "../errors.js";
import {
  applyEmailDeliveryPatch, assertAuthConfigNotLockedOut, projectPublicEmailDelivery,
  redactEmailAuthPatchForAudit, redactGeneralForCrossTenantActivityLog,
  resolveDraftSmtpConfigForTest, resolveEffectiveEmailDelivery,
} from "../services/instance-email-auth.js";
import { instanceSettingsService } from "../services/instance-settings.js";

type Row = Record<string, unknown>;

function makeInstanceSettingsDb() {
  const tableRows = new Map<unknown, Row[]>([[instanceSettings, []]]);
  let nextId = 0;
  let selectCount = 0;
  const rowsQuery = (result: Row[]) => {
    const q: Record<string, unknown> = { then: (ok: (rows: Row[]) => unknown, err?: unknown) => Promise.resolve(result).then(ok, err as never) };
    for (const k of ["where", "orderBy", "limit"]) q[k] = () => q;
    return q as never;
  };
  const serialize = (values: Row): Row =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v]));
  const db = {
    select: () => { selectCount += 1; return { from: (t: unknown) => rowsQuery([...(tableRows.get(t) ?? [])]) }; },
    insert: (t: unknown) => ({ values: (v: Row) => ({ onConflictDoUpdate: () => ({ returning: () => {
      const row = { id: `row-${++nextId}`, ...serialize(v) }; tableRows.get(t)!.push(row); return rowsQuery([row]);
    } }) }) }),
    update: (t: unknown) => ({ set: (v: Row) => ({ where: () => ({ returning: () => {
      const merged = (tableRows.get(t) ?? []).map((row) => ({ ...row, ...serialize(v) })); tableRows.set(t, merged); return rowsQuery(merged);
    } }) }) }),
  } as unknown as Db;
  return { db, tableRows, getSelectCount: () => selectCount };
}

const SMTP_ENV = {
  PAPERWORK_SMTP_HOST: "env.smtp.example.com",
  PAPERWORK_SMTP_PORT: "587",
  PAPERWORK_SMTP_FROM: "env@example.com",
  PAPERWORK_SMTP_USER: "env-user",
  PAPERWORK_SMTP_PASS: "env-pass",
};

afterEach(() => vi.unstubAllEnvs());

describe("shared emailDelivery & authMethods schemas", () => {
  it("validates public config and rejects passwordConfigured/source/unknown fields in patches", () => {
    const validRead = instanceGeneralSettingsSchema.parse({
      censorUsernameInLogs: false,
      emailDelivery: { enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "a@b.com", user: "u", passwordConfigured: true, source: "saved" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: true } },
    });
    expect(validRead.emailDelivery?.passwordConfigured).toBe(true);
    expect(validRead.authMethods?.emailOtp.enabled).toBe(true);

    expect(patchInstanceGeneralSettingsSchema.parse({
      emailDelivery: { enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "a@b.com", user: "u", password: "pw" },
      authMethods: { emailOtp: { enabled: true } },
    }).emailDelivery?.password).toBe("pw");
    expect(patchInstanceGeneralSettingsSchema.parse({ emailDelivery: null }).emailDelivery).toBeNull();
    expect(testEmailDeliverySchema.parse({ recipientEmail: "admin@example.com", draft: { host: "smtp.example.com" } }).recipientEmail).toBe("admin@example.com");

    const invalidPatches = [
      { emailDelivery: { passwordConfigured: true } },
      { emailDelivery: { source: "saved" } },
      { emailDelivery: { passwordEncrypted: {} } },
      { emailDelivery: { host: "bad host.com" } },
      { emailDelivery: { from: "a@b.com\r\nBcc: evil@x.com" } },
      { authMethods: { emailOtp: { enabled: true, extra: 1 } } },
    ];
    for (const bad of invalidPatches) expect(patchInstanceGeneralSettingsSchema.safeParse(bad).success).toBe(false);
    expect(patchEmailDeliverySchema.safeParse({ passwordConfigured: false }).success).toBe(false);
    expect(patchEmailDeliverySchema.safeParse({ source: "env" }).success).toBe(false);
    expect(testEmailDeliverySchema.safeParse({ draft: { passwordConfigured: true } }).success).toBe(false);
  });
});

describe("SMTP encryption, zero plaintext JSONB, and (host,port,secure,user) binding", () => {
  it("encrypts password at rest with zero plaintext in JSONB, masks projection, and clears on null/empty", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const { db, tableRows } = makeInstanceSettingsDb();
    const svc = instanceSettingsService(db);

    const saved = await svc.updateGeneral({
      emailDelivery: { enabled: true, host: " smtp.example.com ", port: 587, secure: false, from: "Paperwork <no-reply@example.com>", user: "mailer", password: "smtp-secret-value" },
    });
    const rawGeneral = tableRows.get(instanceSettings)![0]!.general as Record<string, unknown>;
    expect(JSON.stringify(rawGeneral)).not.toContain("smtp-secret-value");
    expect(rawGeneral.emailDelivery).not.toHaveProperty("password");
    expect(rawGeneral.emailDelivery).toMatchObject({
      enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "Paperwork <no-reply@example.com>", user: "mailer",
      passwordEncrypted: { material: { scheme: "local_encrypted_v1" } },
    });
    expect(instanceGeneralSettingsSchema.parse(saved.general).emailDelivery).toEqual({
      enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "Paperwork <no-reply@example.com>", user: "mailer", passwordConfigured: true, source: "saved",
    });

    // Changing only `from` preserves bound password; clearing with "" or null removes passwordEncrypted
    const updatedFrom = await svc.updateGeneral({ emailDelivery: { from: "ops@example.com" } });
    expect(updatedFrom.general.emailDelivery?.passwordConfigured).toBe(true);
    const disabledClearedEmpty = await svc.updateGeneral({ emailDelivery: { enabled: false, password: "" } });
    expect(disabledClearedEmpty.general.emailDelivery?.passwordConfigured).toBe(false);
    expect((tableRows.get(instanceSettings)![0]!.general as any).emailDelivery.passwordEncrypted).toBeUndefined();

    await svc.updateGeneral({ emailDelivery: { enabled: true, password: "second-secret" } });
    const clearedNull = await svc.updateGeneral({ emailDelivery: { enabled: false, password: null } });
    expect(clearedNull.general.emailDelivery?.passwordConfigured).toBe(false);
  });

  it("enforces (host,port,secure,user) binding in both PATCH and resolveDraftSmtpConfigForTest", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const stored = await applyEmailDeliveryPatch(undefined, {
      enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "a@example.com", user: "mailer", password: "bound-password",
    });

    // Matching 4-tuple (including host case difference) reuses stored password
    const reused = await resolveDraftSmtpConfigForTest(stored, { host: "SMTP.EXAMPLE.COM", from: "other@example.com" }, {});
    expect(reused).toMatchObject({ host: "SMTP.EXAMPLE.COM", port: 587, secure: false, user: "mailer", pass: "bound-password", from: "other@example.com" });

    // Mutating ANY of host, port, secure, user without new password must reject 400 in both PATCH and test-draft
    const mutations = [{ host: "evil.attacker.com" }, { port: 2525 }, { secure: true }, { user: "other-user" }];
    for (const mut of mutations) {
      await expect(applyEmailDeliveryPatch(stored, mut)).rejects.toMatchObject({ status: 400 });
      await expect(resolveDraftSmtpConfigForTest(stored, mut, {})).rejects.toMatchObject({ status: 400 });
    }

    // Mutating host while disabled clears passwordEncrypted instead of keeping old secret
    const disabledSwap = await applyEmailDeliveryPatch(stored, { enabled: false, host: "other.example.com" });
    expect(disabledSwap?.passwordEncrypted).toBeUndefined();
    await expect(applyEmailDeliveryPatch(disabledSwap, { enabled: true })).rejects.toBeInstanceOf(HttpError);

    // Providing an explicit new password works for both PATCH and draft test
    const draftWithPwd = await resolveDraftSmtpConfigForTest(stored, { host: "new.smtp.com", password: "fresh-password" }, {});
    expect(draftWithPwd.pass).toBe("fresh-password");
  });
});

describe("fail-closed decrypt, env fallback contract, webhook reset, and lockout guard", () => {
  it("never throws on corrupt passwordEncrypted, never falls back to env, and honors webhook passwordResetAvailable", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const stored = await applyEmailDeliveryPatch(undefined, {
      enabled: true, host: "db.smtp.com", port: 465, secure: true, from: "db@example.com", user: "u", password: "pw",
    });

    // No saved DB record -> env fallback (or undefined when no env)
    expect(await resolveEffectiveEmailDelivery(undefined, SMTP_ENV)).toMatchObject({ source: "env", decryptFailed: false, passwordResetAvailable: true });
    expect(await resolveEffectiveEmailDelivery(undefined, {})).toEqual({ smtpConfig: undefined, source: "none", decryptFailed: false, passwordResetAvailable: false });
    expect(await resolveEffectiveEmailDelivery(undefined, { PAPERWORK_AUTH_RESET_WEBHOOK_URL: "https://hooks.example.com/reset" }))
      .toEqual({ smtpConfig: undefined, source: "none", decryptFailed: false, passwordResetAvailable: true });
    expect(await resolveEffectiveEmailDelivery(undefined, { PAPERCLIP_AUTH_RESET_WEBHOOK_URL: "http://localhost:9000/reset" }))
      .toEqual({ smtpConfig: undefined, source: "none", decryptFailed: false, passwordResetAvailable: true });

    // Explicitly saved & disabled -> smtpConfig: null (NO env fallback!)
    const disabled = await applyEmailDeliveryPatch(stored, { enabled: false });
    expect(await resolveEffectiveEmailDelivery(disabled, SMTP_ENV)).toEqual({
      smtpConfig: null, source: "none", decryptFailed: false, passwordResetAvailable: false,
    });

    // Wrong master key -> fail-closed, logs warn, no throw, NO env fallback; webhook still keeps passwordResetAvailable true
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "b2".repeat(32));
    const warn = vi.fn();
    const corruptKey = await resolveEffectiveEmailDelivery(
      stored, { ...SMTP_ENV, PAPERWORK_AUTH_RESET_WEBHOOK_URL: "https://hooks.example.com/reset" }, { warn },
    );
    expect(corruptKey).toEqual({ smtpConfig: null, source: "none", decryptFailed: true, passwordResetAvailable: true });
    expect(warn).toHaveBeenCalledTimes(1);

    // Malformed passwordEncrypted shape -> fail-closed, logs warn, no throw
    const malformed = await resolveEffectiveEmailDelivery({ ...stored, passwordEncrypted: { broken: true } }, SMTP_ENV, { warn });
    expect(malformed).toEqual({ smtpConfig: null, source: "none", decryptFailed: true, passwordResetAvailable: false });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("enforces merged-next-state lockout guard and atomic single-read resolveEffectiveAuthConfig", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const { db, getSelectCount } = makeInstanceSettingsDb();
    const svc = instanceSettingsService(db);

    // Rejects enabling OTP without SMTP
    await expect(svc.updateGeneral({ authMethods: { emailOtp: { enabled: true } } })).rejects.toMatchObject({ status: 400 });
    // Rejects leaving 0 usable methods
    await expect(svc.updateGeneral({ authMethods: { emailPassword: { enabled: false } } })).rejects.toMatchObject({ status: 400 });

    // Atomic single PATCH: enable SMTP + OTP and disable password simultaneously -> PASSES
    await svc.updateGeneral({
      emailDelivery: { enabled: true, host: "smtp.example.com", port: 587, secure: false, from: "a@example.com", user: "u", password: "pw" },
      authMethods: { emailPassword: { enabled: false }, emailOtp: { enabled: true } },
    });

    // Disabling SMTP while OTP is enabled (and password is off) -> rejected before persist
    await expect(svc.updateGeneral({ emailDelivery: { enabled: false } })).rejects.toMatchObject({ status: 400 });

    // Undecryptable social provider does NOT satisfy lockout guard
    await expect(assertAuthConfigNotLockedOut({
      nextSocialAuthRaw: { google: { enabled: true, clientId: "gid", clientSecretEncrypted: { material: { scheme: "local_encrypted_v1", iv: "x", tag: "y", ciphertext: "z" } } } },
      nextEmailDeliveryRaw: { enabled: false, port: 587, secure: false },
      nextAuthMethods: { emailPassword: { enabled: false }, emailOtp: { enabled: false } },
      environment: {},
    })).rejects.toMatchObject({ status: 400 });

    // Single DB read via resolveEffectiveAuthConfig; rotated key forces emailOtp false fail-closed
    const before = getSelectCount();
    const active = await svc.resolveEffectiveAuthConfig({});
    expect(getSelectCount() - before).toBe(1);
    expect(active.authMethods).toEqual({ emailPassword: { enabled: false }, emailOtp: { enabled: true } });
    expect(active.emailDelivery.source).toBe("saved");

    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "c3".repeat(32));
    const failed = await svc.resolveEffectiveAuthConfig(SMTP_ENV);
    expect(failed.emailDelivery).toEqual({ smtpConfig: null, source: "none", decryptFailed: true, passwordResetAvailable: false });
    expect(failed.authMethods).toEqual({ emailPassword: { enabled: false }, emailOtp: { enabled: false } });
  });

  it("redacts emailDelivery secrets in patch audit and strips host/user/from in cross-tenant activity logs", () => {
    const patch = { emailDelivery: { enabled: true, host: "smtp.corp.internal", port: 587, secure: false, from: "ops@corp.internal", user: "svc-mail", password: "top-secret-password" } };
    const redactedPatch = redactEmailAuthPatchForAudit(patch);
    expect(redactedPatch.emailDelivery).toEqual({ enabled: true, host: "[REDACTED]", port: 587, secure: false, from: "[REDACTED]", user: "[REDACTED]", password: "[REDACTED]" });
    expect(patch.emailDelivery.password).toBe("top-secret-password");

    const general = {
      censorUsernameInLogs: false,
      emailDelivery: projectPublicEmailDelivery(undefined, SMTP_ENV),
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: false } },
    };
    const crossTenant = redactGeneralForCrossTenantActivityLog(general);
    expect(crossTenant.emailDelivery).toEqual({ enabled: true, port: 587, secure: false, passwordConfigured: true, source: "env" });
    expect(JSON.stringify(crossTenant)).not.toContain("env.smtp.example.com");
    expect(JSON.stringify(crossTenant)).not.toContain("env-user");
    expect(JSON.stringify(crossTenant)).not.toContain("env@example.com");
    expect(general.emailDelivery.host).toBe("env.smtp.example.com");
  });
});
