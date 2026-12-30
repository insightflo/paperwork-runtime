import type { Db } from "@paperwork/db";
import { companies, instanceSettings } from "@paperwork/db";
import {
  type InstanceGeneralSettings, type InstanceExperimentalSettings, instanceExperimentalSettingsSchema, judgmentBaseUrlSchema,
  judgmentModelIdSchema, type PatchInstanceGeneralSettings, type PatchInstanceExperimentalSettings, type InstanceSettings,
} from "@paperwork/shared";
import type { InstanceAuthMethodsSettings, InstanceEmailDeliveryPatch, LlmStructuredConnectionTestResult } from "@paperwork/shared/types/instance";
import { hiddenModelsSchema, llmStructuredProviderFieldsSchema, promptCacheTtlSchema, providerAccountPoolStrategySchema, recoveryAnalystProviderIdSchema, recoveryOverrideStringSchema, type LlmStructuredTestConnectionInput } from "@paperwork/shared/validators/instance";
import { eq } from "drizzle-orm";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { mergeDiskRetentionPatch, normalizeDiskRetentionSettings, runLlmStructuredConnectionTest } from "./instance-settings-llm-test.js";
import type { SocialAuthProvider } from "../auth/social-providers.js";
import {
  applyInstanceEmailAuthPatches, normalizeStoredAuthMethods, normalizeStoredEmailDelivery,
  projectPublicAuthMethods, projectPublicEmailDelivery, resolveDraftSmtpConfigForTest,
  resolveEffectiveAuthConfigFromGeneral, type EffectiveInstanceAuthConfig, type StoredEmailDeliverySettings,
} from "./instance-email-auth.js";
import {
  applySocialAuthPatch, hasEncryptedMaterial, normalizeSetupChecklist, normalizeStoredSocialAuth, projectPublicSocialAuth,
  resolveEffectiveSocialAuthProviders as resolveStoredEffectiveSocialAuthProviders, type StoredSocialAuthSettings,
} from "./instance-social-auth.js";

const DEFAULT_SINGLETON_KEY = "default";
/** [S1-48 rework 5 — Option B] Internal switch-anchor key for heartbeat finalization V1.
 * Persisted INSIDE the `instance_settings.experimental` JSONB next to the normalized
 * keys by `updateExperimental`'s locked off→on transition, but deliberately NOT a
 * schema key: `normalizeExperimentalSettings` strips it before the strict schema parse,
 * so the public GET/PATCH response shape stays byte-identical. Read back only via
 * SQL/JSONB by mission-oversight-shadow.ts; a flag set to `true` without this anchor
 * (pre-upgrade row or direct DB edit) fails closed there to main's ghost behavior. */
const HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY = "heartbeatFinalizationV1EnabledAt";
type StoredGeneralSettings = Omit<InstanceGeneralSettings, "socialAuth" | "emailDelivery" | "authMethods"> & {
  socialAuth?: StoredSocialAuthSettings; emailDelivery?: StoredEmailDeliverySettings; authMethods?: InstanceAuthMethodsSettings;
};

function projectPublicGeneralSettings(general: StoredGeneralSettings): InstanceGeneralSettings {
  return {
    ...general,
    socialAuth: projectPublicSocialAuth(general.socialAuth),
    emailDelivery: projectPublicEmailDelivery(general.emailDelivery),
    authMethods: projectPublicAuthMethods(general.authMethods),
  };
}

function readProviders(raw: unknown) {
  return Array.isArray(raw) ? raw.flatMap((entry: unknown) => {
    const parsed = llmStructuredProviderFieldsSchema.safeParse(entry);
    if (!parsed.success) return [];
    const { model, ...fields } = parsed.data;
    const { apiKeyEncrypted } = entry as Record<string, unknown>;
    return [{ ...fields, ...(model ? { model } : {}), apiKeyEncrypted }];
  }) : undefined;
}

async function resolveKey(encrypted: unknown) {
  if (!hasEncryptedMaterial(encrypted)) return undefined;
  return localEncryptedProvider.resolveVersion({ material: encrypted.material, externalRef: null }).catch(() => undefined);
}

function normalizeGeneralSettings(raw: unknown): StoredGeneralSettings {
  const source = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const baseUrl = judgmentBaseUrlSchema.safeParse(source.judgmentBaseUrl);
  const modelId = judgmentModelIdSchema.safeParse(source.judgmentModelId);
  const llmBaseUrl = judgmentBaseUrlSchema.safeParse(source.llmStructuredBaseUrl);
  const llmModel = judgmentModelIdSchema.safeParse(source.llmStructuredModel);
  const providers = readProviders(source.llmStructuredProviders);
  const defaultProvider = providers?.find(({ id }) => id === source.llmStructuredDefaultProviderId);
  const hiddenModels = hiddenModelsSchema.safeParse(source.hiddenModels);
  const promptCacheTtl = promptCacheTtlSchema.safeParse(source.promptCacheTtl);
  const poolStrategy = providerAccountPoolStrategySchema.safeParse(source.providerAccountPoolStrategy);
  const diskRetention = normalizeDiskRetentionSettings(source.diskRetention);
  const socialAuth = normalizeStoredSocialAuth(source.socialAuth);
  const emailDelivery = normalizeStoredEmailDelivery(source.emailDelivery);
  const authMethods = normalizeStoredAuthMethods(source.authMethods);
  const setupChecklist = normalizeSetupChecklist(source.setupChecklist);
  const analystProviderId = recoveryAnalystProviderIdSchema.safeParse(source.recoveryAnalystProviderId);
  const analystModel = recoveryOverrideStringSchema.safeParse(source.recoveryAnalystModel);
  const turnModel = recoveryOverrideStringSchema.safeParse(source.recoveryTurnModel);
  const turnProvider = recoveryOverrideStringSchema.safeParse(source.recoveryTurnProvider);
  const turnThinking = recoveryOverrideStringSchema.safeParse(source.recoveryTurnThinking);
  // 필드 단위 검증: 한 필드가 손상되어도 다른 필드(예: censorUsernameInLogs)까지
  // 기본값으로 되돌리지 않는다. null/불량값은 해당 오버라이드만 뺀다.
  return {
    censorUsernameInLogs: source.censorUsernameInLogs === true,
    ...(baseUrl.success && baseUrl.data !== null ? { judgmentBaseUrl: baseUrl.data } : {}),
    ...(modelId.success && modelId.data !== null ? { judgmentModelId: modelId.data } : {}),
    judgmentApiKeyConfigured: hasEncryptedMaterial(source.judgmentApiKeyEncrypted),
    ...(llmBaseUrl.success && llmBaseUrl.data !== null ? { llmStructuredBaseUrl: llmBaseUrl.data } : {}),
    ...(llmModel.success && llmModel.data !== null ? { llmStructuredModel: llmModel.data } : {}),
    llmStructuredApiKeyConfigured: hasEncryptedMaterial(source.llmStructuredApiKeyEncrypted),
    ...(providers ? { llmStructuredProviders: providers.map(({ apiKeyEncrypted, ...fields }) =>
      ({ ...fields, apiKeyConfigured: hasEncryptedMaterial(apiKeyEncrypted) })) } : {}),
    ...(defaultProvider ? { llmStructuredDefaultProviderId: defaultProvider.id } : {}),
    ...(analystProviderId.success && analystProviderId.data !== null ? { recoveryAnalystProviderId: analystProviderId.data } : {}),
    ...(analystModel.success && analystModel.data !== null ? { recoveryAnalystModel: analystModel.data } : {}),
    ...(turnModel.success && turnModel.data !== null ? { recoveryTurnModel: turnModel.data } : {}),
    ...(turnProvider.success && turnProvider.data !== null ? { recoveryTurnProvider: turnProvider.data } : {}),
    ...(turnThinking.success && turnThinking.data !== null ? { recoveryTurnThinking: turnThinking.data } : {}),
    ...(hiddenModels.success && hiddenModels.data.length > 0 ? { hiddenModels: hiddenModels.data } : {}),
    ...(promptCacheTtl.success && promptCacheTtl.data ? { promptCacheTtl: promptCacheTtl.data } : {}),
    ...(poolStrategy.success && poolStrategy.data ? { providerAccountPoolStrategy: poolStrategy.data } : {}),
    ...(diskRetention ? { diskRetention } : {}),
    ...(socialAuth ? { socialAuth } : {}),
    ...(emailDelivery ? { emailDelivery } : {}),
    ...(authMethods ? { authMethods } : {}),
    ...(setupChecklist ? { setupChecklist } : {}),
  };
}

async function resolveLlmRuntimeConfig(general: Record<string, unknown>, providerId?: string) {
  const providers = readProviders(general.llmStructuredProviders);
  const selectedId = providerId ?? general.llmStructuredDefaultProviderId ?? providers?.[0]?.id;
  const provider = providers?.find(({ id }) => id === selectedId);
  if (provider) return { baseUrl: provider.baseUrl, model: provider.model, apiKey: await resolveKey(provider.apiKeyEncrypted) };
  const { llmStructuredBaseUrl: baseUrl, llmStructuredModel: model } = normalizeGeneralSettings(general);
  return { baseUrl, model, apiKey: await resolveKey(general.llmStructuredApiKeyEncrypted) };
}

// [소비 하드닝 4단계 — 플래그 쓰기 경로] 스키마와 이 투영이 함께 있어야 PATCH 로 저장된다.
// [소비 하드닝 4단계] 파싱 실패 폴백 기본값도 스키마 전체 키와 일치시킨다(fail-open).
// [S1-48 rework 5 — Option B] The internal switch anchor shares the experimental JSONB
// with the public keys but is NOT a schema key, and the schema is strict: without this
// strip a stored anchor would make the whole object unparsable and fail-open every flag
// to defaults on the next read. Stripping keeps the anchor invisible to the public
// projection while a genuinely malformed value (e.g. enableHeartbeatFinalizationV1:
// "invalid") still fails open exactly as before.
function normalizeExperimentalSettings(raw: unknown): InstanceExperimentalSettings {
  const source = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) } : {};
  delete source[HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY];
  const parsed = instanceExperimentalSettingsSchema.safeParse(source);
  return parsed.success ? parsed.data : instanceExperimentalSettingsSchema.parse({});
}

function toInstanceSettings(row: typeof instanceSettings.$inferSelect): InstanceSettings {
  return {
    id: row.id,
    general: projectPublicGeneralSettings(normalizeGeneralSettings(row.general)),
    experimental: normalizeExperimentalSettings(row.experimental),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function instanceSettingsService(db: Db) {
  async function getOrCreateRow() {
    const existing = await db.select().from(instanceSettings)
      .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY)).then((rows) => rows[0] ?? null);
    if (existing) return existing;
    const now = new Date();
    const [created] = await db.insert(instanceSettings)
      .values({ singletonKey: DEFAULT_SINGLETON_KEY, general: {}, experimental: {}, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [instanceSettings.singletonKey], set: { updatedAt: now } })
      .returning();
    return created;
  }

  return {
    get: async (): Promise<InstanceSettings> => toInstanceSettings(await getOrCreateRow()),

    getGeneral: async (): Promise<InstanceGeneralSettings> => {
      const row = await getOrCreateRow();
      return projectPublicGeneralSettings(normalizeGeneralSettings(row.general));
    },
    /** 저장된 판단(Jev) API 키 복호화. 미설정·실패면 undefined(server env 키 폴백 유지). */
    getJudgmentApiKey: async (): Promise<string | undefined> =>
      resolveKey((await getOrCreateRow()).general.judgmentApiKeyEncrypted),

    getLlmStructuredRuntimeConfig: async (providerId?: string): Promise<{ baseUrl?: string; model?: string; apiKey?: string }> =>
      resolveLlmRuntimeConfig((await getOrCreateRow()).general, providerId),

    resolveEffectiveSocialAuthProviders: async (environment?: Readonly<Record<string, string | undefined>>): Promise<SocialAuthProvider[]> =>
      resolveStoredEffectiveSocialAuthProviders((await getOrCreateRow()).general.socialAuth, environment),

    resolveEffectiveAuthConfig: async (environment?: Readonly<Record<string, string | undefined>>): Promise<EffectiveInstanceAuthConfig> =>
      resolveEffectiveAuthConfigFromGeneral((await getOrCreateRow()).general, environment),

    resolveDraftSmtpConfigForTest: async (draft?: InstanceEmailDeliveryPatch, environment?: Readonly<Record<string, string | undefined>>) =>
      resolveDraftSmtpConfigForTest((await getOrCreateRow()).general.emailDelivery, draft, environment),

    getRecoveryAnalystRuntimeConfig: async (): Promise<{ baseUrl?: string; model?: string; apiKey?: string }> => {
      const { general } = await getOrCreateRow();
      const normalized = normalizeGeneralSettings(general);
      const requested = normalized.recoveryAnalystProviderId;
      const valid = requested !== undefined && readProviders(general.llmStructuredProviders)?.some(({ id }) => id === requested) === true;
      const base = await resolveLlmRuntimeConfig(general, valid ? requested : undefined);
      return { ...base, ...(normalized.recoveryAnalystModel ? { model: normalized.recoveryAnalystModel } : {}) };
    },

    getRecoveryTurnModelOverride: async (): Promise<{ model?: string; provider?: string; thinking?: string }> => {
      const g = normalizeGeneralSettings((await getOrCreateRow()).general);
      return { ...(g.recoveryTurnModel ? { model: g.recoveryTurnModel } : {}),
        ...(g.recoveryTurnProvider ? { provider: g.recoveryTurnProvider } : {}),
        ...(g.recoveryTurnThinking ? { thinking: g.recoveryTurnThinking } : {}) };
    },

    testLlmStructuredConnection: async (
      input: LlmStructuredTestConnectionInput, deps?: { fetchImpl?: typeof fetch },
    ): Promise<LlmStructuredConnectionTestResult> => {
      let apiKey = input.apiKey?.trim();
      if (!apiKey) {
        const { general } = await getOrCreateRow();
        const encrypted = input.providerId === undefined ? general.llmStructuredApiKeyEncrypted
          : readProviders(general.llmStructuredProviders)?.find(({ id }) => id === input.providerId)?.apiKeyEncrypted;
        apiKey = await resolveKey(encrypted);
      }
      return runLlmStructuredConnectionTest(input, apiKey, deps?.fetchImpl);
    },

    getExperimental: async (): Promise<InstanceExperimentalSettings> => {
      const row = await getOrCreateRow();
      return normalizeExperimentalSettings(row.experimental);
    },

    updateGeneral: async (patch: PatchInstanceGeneralSettings): Promise<InstanceSettings> => {
      const current = await getOrCreateRow();
      const currentGeneral = normalizeGeneralSettings(current.general);
      const {
        diskRetention: patchDiskRetention, socialAuth: patchSocialAuth,
        emailDelivery: patchEmailDelivery, authMethods: patchAuthMethods,
        setupChecklist: patchSetupChecklist, ...scalarPatch
      } = patch;
      const nextGeneral: Record<string, unknown> = {
        ...normalizeGeneralSettings({ ...currentGeneral, ...scalarPatch }),
      };
      const nextDiskRetention = mergeDiskRetentionPatch(currentGeneral.diskRetention, patchDiskRetention);
      if (nextDiskRetention) nextGeneral.diskRetention = nextDiskRetention;
      else delete nextGeneral.diskRetention;
      if (patchSocialAuth !== undefined) {
        const nextSocialAuth = await applySocialAuthPatch(currentGeneral.socialAuth, patchSocialAuth);
        if (nextSocialAuth) nextGeneral.socialAuth = nextSocialAuth;
        else delete nextGeneral.socialAuth;
      }
      await applyInstanceEmailAuthPatches({
        currentGeneralRaw: current.general, nextGeneral, patchSocialAuth, patchEmailDelivery, patchAuthMethods,
      });
      if (patchSetupChecklist !== undefined) {
        const nextChecklist = normalizeSetupChecklist({ ...currentGeneral.setupChecklist, ...patchSetupChecklist });
        if (nextChecklist) nextGeneral.setupChecklist = nextChecklist;
        else delete nextGeneral.setupChecklist;
      }
      for (const maskedFlag of ["llmStructuredApiKeyConfigured", "judgmentApiKeyConfigured"] as const) delete nextGeneral[maskedFlag];
      if (typeof patch.llmStructuredApiKey === "string") {
        const { material } = await localEncryptedProvider.createVersion({ value: patch.llmStructuredApiKey, externalRef: null });
        nextGeneral.llmStructuredApiKeyEncrypted = { material };
      } else if (patch.llmStructuredApiKey === undefined && Object.hasOwn(current.general, "llmStructuredApiKeyEncrypted")) {
        nextGeneral.llmStructuredApiKeyEncrypted = current.general.llmStructuredApiKeyEncrypted;
      }
      if (typeof patch.judgmentApiKey === "string") {
        const { material } = await localEncryptedProvider.createVersion({ value: patch.judgmentApiKey, externalRef: null });
        nextGeneral.judgmentApiKeyEncrypted = { material };
      } else if (patch.judgmentApiKey === undefined && Object.hasOwn(current.general, "judgmentApiKeyEncrypted")) {
        nextGeneral.judgmentApiKeyEncrypted = current.general.judgmentApiKeyEncrypted;
      }
      const existing = readProviders(current.general.llmStructuredProviders);
      if (patch.llmStructuredProviders !== undefined) {
        nextGeneral.llmStructuredProviders = await Promise.all(patch.llmStructuredProviders.map(async ({ apiKey, ...fields }) => {
          const encrypted = apiKey === undefined ? existing?.find(({ id }) => id === fields.id)?.apiKeyEncrypted
            : apiKey === null ? undefined : { material: (await localEncryptedProvider.createVersion({ value: apiKey, externalRef: null })).material };
          return { ...fields, ...(hasEncryptedMaterial(encrypted) ? { apiKeyEncrypted: encrypted } : {}) };
        }));
      } else if (existing) {
        nextGeneral.llmStructuredProviders = existing;
      }
      const [updated] = await db.update(instanceSettings)
        .set({ general: nextGeneral, updatedAt: new Date() })
        .where(eq(instanceSettings.id, current.id)).returning();
      return toInstanceSettings(updated ?? current);
    },

    updateExperimental: async (patch: PatchInstanceExperimentalSettings): Promise<InstanceSettings> => {
      // [S1-48 rework 5 — Option B, advisor-g3-1713-r2/r3] The flag is a runtime switch,
      // and a step reworked while V1 was off can still satisfy the shadow reader's
      // generation accounting after the switch (slack-carrying steps), so the pre-switch
      // same-generation queued row hid a real liveness ghost on 571abb042. Bumping
      // executionGeneration on the switch (rework 4) was rejected because that column is
      // the global attempt-identity fence; instead the transition is recorded AS DATA:
      // an internal heartbeatFinalizationV1EnabledAt anchor is minted exactly once at the
      // off→on transition, so pre-switch and post-switch admissions are separated with
      // ZERO mutation of any workflow_step_runs row. The read-modify-write (normalize,
      // transition, persist) runs in one db.transaction under .for("update") on the
      // settings singleton (the same safe lock pattern as rework 4, zero lock on
      // workflow_step_runs): concurrent PATCHes serialize on the row, so exactly one
      // off→on writer mints the anchor and no later PATCH can clobber or forward-reset
      // it. The anchor is stored alongside the normalized keys and stripped on every
      // read by normalizeExperimentalSettings, so the public API shape is unchanged.
      return db.transaction(async (tx) => {
        const [locked] = await tx.select().from(instanceSettings)
          .where(eq(instanceSettings.singletonKey, DEFAULT_SINGLETON_KEY)).for("update");
        let current = locked ?? null;
        if (!current) {
          const now = new Date();
          const [created] = await tx.insert(instanceSettings)
            .values({ singletonKey: DEFAULT_SINGLETON_KEY, general: {}, experimental: {}, createdAt: now, updatedAt: now })
            .onConflictDoUpdate({ target: [instanceSettings.singletonKey], set: { updatedAt: now } })
            .returning();
          current = created!;
        }
        const prevExperimental = normalizeExperimentalSettings(current.experimental);
        const nextExperimental = normalizeExperimentalSettings({ ...prevExperimental, ...patch });
        // Raw record read: the anchor is not a schema key, so it survives only in the
        // stored JSONB — never in a normalized projection.
        const prevEnabledAt = typeof current.experimental[HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY] === "string"
          ? current.experimental[HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY] : undefined;
        const nextEnabled = nextExperimental.enableHeartbeatFinalizationV1 === true;
        // Mint exactly once at off→on; preserve through true→true and unrelated PATCHes
        // (a forward reset would un-exempt legitimate post-switch admissions); drop the
        // anchor once the flag is no longer true. `true` with no anchor (pre-upgrade row
        // or direct DB edit) stays anchor-less: the reader fails closed.
        const enabledAt = prevExperimental.enableHeartbeatFinalizationV1 !== true && nextEnabled
          ? new Date().toISOString()
          : nextEnabled && typeof prevEnabledAt === "string" ? prevEnabledAt : undefined;
        const [updated] = await tx.update(instanceSettings)
          .set({ experimental: { ...nextExperimental, ...(enabledAt ? { [HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY]: enabledAt } : {}) },
            updatedAt: new Date() })
          .where(eq(instanceSettings.id, current.id)).returning();
        return toInstanceSettings(updated ?? current);
      });
    },

    listCompanyIds: async (): Promise<string[]> =>
      db.select({ id: companies.id }).from(companies).then((rows) => rows.map((row) => row.id)),
  };
}
