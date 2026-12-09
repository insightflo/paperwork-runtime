import { afterEach, describe, expect, it, vi } from "vitest";
import { instanceSettings, type Db } from "@paperwork/db";
import { instanceGeneralSettingsSchema, patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  applySocialAuthPatch,
  normalizeStoredSocialAuth,
  projectPublicSocialAuth,
  redactSocialAuthPatchForAudit,
  resolveEffectiveSocialAuthProviders,
} from "../services/instance-social-auth.js";

type Row = Record<string, unknown>;

function makeInstanceSettingsDb() {
  const tableRows = new Map<unknown, Row[]>([[instanceSettings, []]]);
  let nextId = 0;
  const rowsQuery = (result: Row[]) => {
    const q: Record<string, unknown> = { then: (ok: (rows: Row[]) => unknown, err?: unknown) => Promise.resolve(result).then(ok, err as never) };
    for (const k of ["where", "orderBy", "limit"]) q[k] = () => q;
    return q as never;
  };
  const serialize = (values: Row): Row =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v !== null && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v]));
  const db = {
    select: () => ({ from: (t: unknown) => rowsQuery([...(tableRows.get(t) ?? [])]) }),
    insert: (t: unknown) => ({
      values: (v: Row) => ({
        onConflictDoUpdate: () => ({
          returning: () => {
            const row = { id: `row-${++nextId}`, ...serialize(v) };
            tableRows.get(t)!.push(row);
            return rowsQuery([row]);
          },
        }),
      }),
    }),
    update: (t: unknown) => ({
      set: (v: Row) => ({
        where: () => ({
          returning: () => {
            const merged = (tableRows.get(t) ?? []).map((row) => ({ ...row, ...serialize(v) }));
            tableRows.set(t, merged);
            return rowsQuery(merged);
          },
        }),
      }),
    }),
  } as unknown as Db;
  return { db, tableRows };
}

afterEach(() => vi.unstubAllEnvs());

describe("shared instance socialAuth & setupChecklist schemas", () => {
  it("validates masked read settings and rejects secret fields or unknown keys", () => {
    const valid = instanceGeneralSettingsSchema.parse({
      censorUsernameInLogs: false,
      socialAuth: {
        google: { enabled: true, clientId: "gid", clientSecretConfigured: true, source: "saved" },
        microsoft: { enabled: true, clientId: "mid", clientSecretConfigured: true, tenantId: "common", source: "env" },
        github: { enabled: false, clientId: null, clientSecretConfigured: false, source: "none" },
      },
      setupChecklist: { skipSocialAuth: true, skipTeamInvite: false, dismissedAt: "2026-12-09T00:00:00Z" },
    });
    expect(valid.socialAuth?.google?.clientSecretConfigured).toBe(true);
    expect(valid.setupChecklist?.skipSocialAuth).toBe(true);

    const invalidReads = [
      { socialAuth: { google: { enabled: true, clientId: "gid", clientSecretConfigured: true, clientSecret: "raw", source: "saved" } } },
      { socialAuth: { google: { enabled: true, clientId: "gid", clientSecretConfigured: true, clientSecretEncrypted: {}, source: "saved" } } },
      { socialAuth: { facebook: { enabled: true, clientId: "fid", clientSecretConfigured: true, source: "saved" } } },
      { setupChecklist: { skipSocialAuth: true, extra: true } },
    ];
    for (const payload of invalidReads) expect(instanceGeneralSettingsSchema.safeParse(payload).success).toBe(false);
  });

  it("validates strict patch payloads and rejects read-only or unknown fields", () => {
    const parsed = patchInstanceGeneralSettingsSchema.parse({
      socialAuth: {
        google: { enabled: true, clientId: "gid", clientSecret: "secret-1" },
        github: null,
        microsoft: { enabled: true, clientId: "mid", clientSecret: null, tenantId: "contoso" },
      },
      setupChecklist: { skipTeamInvite: true, dismissedAt: null },
    });
    expect(parsed.socialAuth?.github).toBeNull();
    expect(parsed.setupChecklist).toEqual({ skipTeamInvite: true, dismissedAt: null });

    const invalidPatches = [
      { socialAuth: { google: { clientSecretConfigured: true } } },
      { socialAuth: { google: { source: "saved" } } },
      { socialAuth: { twitter: { enabled: true } } },
      { unknownRootField: 1 },
    ];
    for (const payload of invalidPatches) expect(patchInstanceGeneralSettingsSchema.safeParse(payload).success).toBe(false);
  });
});

describe("social auth encryption, masking, and normalization", () => {
  it("encrypts clientSecret at rest, masks projection, preserves on partial patch, and clears on null/empty", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const { db, tableRows } = makeInstanceSettingsDb();
    const svc = instanceSettingsService(db);

    const saved = await svc.updateGeneral({
      socialAuth: { google: { enabled: true, clientId: " google-id ", clientSecret: " super-secret-google " } },
    });
    const rawGeneral = tableRows.get(instanceSettings)![0]!.general as Record<string, unknown>;
    expect(JSON.stringify(rawGeneral)).not.toContain("super-secret-google");
    expect((rawGeneral.socialAuth as Record<string, unknown>).google).toMatchObject({
      enabled: true, clientId: "google-id", clientSecretEncrypted: { material: { scheme: "local_encrypted_v1" } },
    });
    expect((rawGeneral.socialAuth as Record<string, unknown>).google).not.toHaveProperty("clientSecret");

    for (const general of [saved.general, await svc.getGeneral()]) {
      expect(instanceGeneralSettingsSchema.parse(general)).toEqual(general);
      expect(general.socialAuth?.google).toEqual({ enabled: true, clientId: "google-id", clientSecretConfigured: true, source: "saved" });
      expect(JSON.stringify(general)).not.toContain("super-secret-google");
      expect(JSON.stringify(general)).not.toContain("clientSecretEncrypted");
    }

    const disabled = await svc.updateGeneral({ socialAuth: { google: { enabled: false } } });
    expect(disabled.general.socialAuth?.google).toEqual({ enabled: false, clientId: "google-id", clientSecretConfigured: true, source: "saved" });

    const clearedNull = await svc.updateGeneral({ socialAuth: { google: { clientSecret: null } } });
    expect(clearedNull.general.socialAuth?.google?.clientSecretConfigured).toBe(false);
    await svc.updateGeneral({ socialAuth: { google: { clientSecret: "second-secret" } } });
    const clearedBlank = await svc.updateGeneral({ socialAuth: { google: { clientSecret: "   " } } });
    expect(clearedBlank.general.socialAuth?.google?.clientSecretConfigured).toBe(false);

    const removed = await svc.updateGeneral({ socialAuth: { google: null } });
    expect(removed.general.socialAuth?.google?.source).toBe("none");
    expect((tableRows.get(instanceSettings)![0]!.general as Record<string, unknown>).socialAuth).toBeUndefined();
  });

  it("isolates corrupt provider records and strips accidental plaintext secrets", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const stored = await applySocialAuthPatch(undefined, {
      google: { enabled: true, clientId: "gid", clientSecret: "gsec" },
    });
    const normalized = normalizeStoredSocialAuth({
      google: { ...stored!.google, clientSecret: "accidental-plaintext" },
      github: "corrupt-entry",
      kakao: { enabled: true, clientId: "kid", clientSecretEncrypted: { invalid: true } },
    });
    expect(normalized?.google?.clientId).toBe("gid");
    expect(normalized?.google).not.toHaveProperty("clientSecret");
    expect(normalized?.github).toBeUndefined();
    expect(normalized?.kakao).toEqual({ enabled: true, clientId: "kid" });
  });
});

describe("effective social auth provider resolution precedence", () => {
  const env = {
    PAPERWORK_AUTH_GOOGLE_CLIENT_ID: "env-google-id",
    PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET: "env-google-secret",
    PAPERWORK_AUTH_GITHUB_CLIENT_ID: "env-github-id",
    PAPERWORK_AUTH_GITHUB_CLIENT_SECRET: "env-github-secret",
    PAPERWORK_AUTH_KAKAO_CLIENT_ID: "env-kakao-id",
    PAPERWORK_AUTH_KAKAO_CLIENT_SECRET: "env-kakao-secret",
  };

  it("applies saved overrides, explicit disables, env fallback, and fail-closed incomplete/corrupt entries", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const { db } = makeInstanceSettingsDb();
    const svc = instanceSettingsService(db);

    await svc.updateGeneral({
      socialAuth: {
        google: { enabled: true, clientId: "db-google-id", clientSecret: "db-google-secret" },
        github: { enabled: false },
        microsoft: { enabled: true, clientId: "db-ms-id", clientSecret: "db-ms-secret", tenantId: "contoso-tenant" },
        naver: { enabled: true, clientId: "db-naver-only" },
      },
    });

    expect(await svc.resolveEffectiveSocialAuthProviders(env)).toEqual([
      { id: "google", label: "Google", clientId: "db-google-id", clientSecret: "db-google-secret" },
      { id: "microsoft", label: "Microsoft Entra ID", clientId: "db-ms-id", clientSecret: "db-ms-secret", tenantId: "contoso-tenant" },
      { id: "kakao", label: "Kakao", clientId: "env-kakao-id", clientSecret: "env-kakao-secret" },
    ]);

    const partialStored = await applySocialAuthPatch(undefined, { google: { enabled: true, clientId: "db-only-id" } });
    expect(projectPublicSocialAuth(partialStored, env).google).toEqual({ enabled: true, clientId: "db-only-id", clientSecretConfigured: false, source: "saved" });
    expect((await resolveEffectiveSocialAuthProviders(partialStored, env)).find((p) => p.id === "google")).toBeUndefined();

    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "b2".repeat(32));
    expect((await svc.resolveEffectiveSocialAuthProviders(env)).map((p) => p.id)).toEqual(["kakao"]);
  });

  it("sanitizes unsafe saved Microsoft tenantId to common", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const stored = await applySocialAuthPatch(undefined, { microsoft: { enabled: true, clientId: "ms-id", clientSecret: "ms-sec", tenantId: "tenant/injection" } });
    expect(await resolveEffectiveSocialAuthProviders(stored, {})).toEqual([{ id: "microsoft", label: "Microsoft Entra ID", clientId: "ms-id", clientSecret: "ms-sec", tenantId: "common" }]);
  });
});

describe("setupChecklist preservation and audit redaction", () => {
  it("preserves setupChecklist and encrypted socialAuth across sibling general updates", async () => {
    vi.stubEnv("PAPERWORK_SECRETS_MASTER_KEY", "a1".repeat(32));
    const { db } = makeInstanceSettingsDb();
    const svc = instanceSettingsService(db);

    await svc.updateGeneral({ censorUsernameInLogs: true, socialAuth: { google: { enabled: true, clientId: "gid", clientSecret: "gsec" } }, setupChecklist: { skipSocialAuth: true } });
    await svc.updateGeneral({ setupChecklist: { skipTeamInvite: true, dismissedAt: "2026-12-09T10:00:00Z" } });
    await svc.updateGeneral({ judgmentBaseUrl: "https://jev.example.com" });

    const general = await svc.getGeneral();
    expect(general.censorUsernameInLogs).toBe(true);
    expect(general.judgmentBaseUrl).toBe("https://jev.example.com");
    expect(general.socialAuth?.google).toMatchObject({ enabled: true, clientId: "gid", clientSecretConfigured: true, source: "saved" });
    expect(general.setupChecklist).toEqual({ skipSocialAuth: true, skipTeamInvite: true, dismissedAt: "2026-12-09T10:00:00Z" });
    expect(await svc.resolveEffectiveSocialAuthProviders({})).toEqual([{ id: "google", label: "Google", clientId: "gid", clientSecret: "gsec" }]);
  });

  it("redacts non-empty clientSecret for audit logging without mutating the source patch", () => {
    const patch = {
      censorUsernameInLogs: true,
      socialAuth: {
        google: { enabled: true, clientId: "gid", clientSecret: "my-plain-secret" },
        github: { enabled: true, clientSecret: "" },
        kakao: { enabled: false, clientSecret: null },
        naver: null,
      },
    };
    const redacted = redactSocialAuthPatchForAudit(patch);
    expect(redacted.socialAuth?.google?.clientSecret).toBe("[REDACTED]");
    expect(redacted.socialAuth?.github?.clientSecret).toBe("");
    expect(redacted.socialAuth?.kakao?.clientSecret).toBeNull();
    expect(redacted.socialAuth?.naver).toBeNull();
    expect(patch.socialAuth.google.clientSecret).toBe("my-plain-secret");
    expect(JSON.stringify(redacted)).not.toContain("my-plain-secret");
    expect(redactSocialAuthPatchForAudit({ censorUsernameInLogs: false })).toEqual({ censorUsernameInLogs: false });
  });
});
