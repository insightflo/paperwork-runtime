import type {
  InstanceSocialAuthPatch,
  InstanceSocialAuthSettings,
  InstanceSetupChecklistSettings,
  SocialAuthProviderId,
} from "@paperwork/shared/types/instance";
import { instanceSetupChecklistSettingsSchema } from "@paperwork/shared/validators/instance";
import { loadSocialAuthProviders, SOCIAL_AUTH_PROVIDER_IDS, type SocialAuthProvider } from "../auth/social-providers.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import type { StoredSecretVersionMaterial } from "../secrets/types.js";

export type StoredSocialAuthProviderSettings = {
  enabled: boolean;
  clientId?: string | null;
  clientSecretEncrypted?: Record<string, unknown> | null;
  tenantId?: string | null;
};

export type StoredSocialAuthSettings = Partial<Record<SocialAuthProviderId, StoredSocialAuthProviderSettings>>;

type SocialAuthEnvironment = Readonly<Record<string, string | undefined>>;

const PROVIDER_LABELS: Record<SocialAuthProviderId, string> = {
  google: "Google",
  github: "GitHub",
  microsoft: "Microsoft Entra ID",
  kakao: "Kakao",
  naver: "Naver",
};

const MICROSOFT_TENANT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function sanitizeSavedMicrosoftTenantId(tenantId: string | null | undefined): string | undefined {
  const trimmed = trimmedNonEmpty(tenantId);
  if (!trimmed) return undefined;
  return MICROSOFT_TENANT_ID_PATTERN.test(trimmed) ? trimmed : "common";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function hasEncryptedMaterial(value: unknown): value is { material: StoredSecretVersionMaterial } {
  if (!isRecord(value) || !isRecord(value.material)) return false;
  const { material } = value;
  return material.scheme === "local_encrypted_v1" &&
    typeof material.iv === "string" &&
    typeof material.tag === "string" &&
    typeof material.ciphertext === "string";
}

export function normalizeStoredSocialAuth(raw: unknown): StoredSocialAuthSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const normalized: StoredSocialAuthSettings = {};
  for (const id of SOCIAL_AUTH_PROVIDER_IDS) {
    const entry = raw[id];
    if (!isRecord(entry) || typeof entry.enabled !== "boolean") continue;
    const clean: StoredSocialAuthProviderSettings = { enabled: entry.enabled };
    const clientId = trimmedNonEmpty(entry.clientId);
    if (clientId) clean.clientId = clientId;
    if (hasEncryptedMaterial(entry.clientSecretEncrypted)) {
      clean.clientSecretEncrypted = { material: { ...entry.clientSecretEncrypted.material } };
    }
    if (id === "microsoft") {
      const tenantId = trimmedNonEmpty(entry.tenantId);
      if (tenantId) clean.tenantId = tenantId;
    }
    normalized[id] = clean;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function normalizeSetupChecklist(raw: unknown): InstanceSetupChecklistSettings | undefined {
  const parsed = instanceSetupChecklistSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export async function applySocialAuthPatch(
  currentStored: unknown,
  patch: InstanceSocialAuthPatch,
): Promise<StoredSocialAuthSettings | undefined> {
  const next: StoredSocialAuthSettings = { ...(normalizeStoredSocialAuth(currentStored) ?? {}) };
  for (const id of SOCIAL_AUTH_PROVIDER_IDS) {
    const entryPatch = patch[id];
    if (entryPatch === undefined) continue;
    if (entryPatch === null) {
      delete next[id];
      continue;
    }
    const existing = next[id];
    const merged: StoredSocialAuthProviderSettings = {
      enabled: entryPatch.enabled ?? existing?.enabled ?? false,
    };
    if (existing?.clientId) merged.clientId = existing.clientId;
    if (existing?.clientSecretEncrypted) merged.clientSecretEncrypted = existing.clientSecretEncrypted;
    if (id === "microsoft" && existing?.tenantId) merged.tenantId = existing.tenantId;
    if (entryPatch.clientId !== undefined) {
      const clientId = trimmedNonEmpty(entryPatch.clientId);
      if (clientId) merged.clientId = clientId;
      else delete merged.clientId;
    }
    if (entryPatch.clientSecret !== undefined) {
      const clientSecret = trimmedNonEmpty(entryPatch.clientSecret);
      if (!clientSecret) {
        delete merged.clientSecretEncrypted;
      } else {
        const { material } = await localEncryptedProvider.createVersion({ value: clientSecret, externalRef: null });
        merged.clientSecretEncrypted = { material };
      }
    }
    if (id === "microsoft" && entryPatch.tenantId !== undefined) {
      const tenantId = trimmedNonEmpty(entryPatch.tenantId);
      if (tenantId) merged.tenantId = tenantId;
      else delete merged.tenantId;
    }
    next[id] = merged;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function microsoftTenant(id: SocialAuthProviderId, tenantId: string | null | undefined) {
  return id === "microsoft" ? { tenantId: tenantId ?? null } : {};
}

export function projectPublicSocialAuth(
  stored: unknown,
  environment: SocialAuthEnvironment = process.env,
): InstanceSocialAuthSettings {
  const savedEntries = normalizeStoredSocialAuth(stored) ?? {};
  const environmentProviders = new Map(loadSocialAuthProviders(environment).map((provider) => [provider.id, provider]));
  const projected: InstanceSocialAuthSettings = {};
  for (const id of SOCIAL_AUTH_PROVIDER_IDS) {
    const saved = savedEntries[id];
    const hasSavedConfig = saved !== undefined &&
      (Boolean(saved.clientId) || hasEncryptedMaterial(saved.clientSecretEncrypted) || saved.enabled === false);
    if (saved && hasSavedConfig) {
      projected[id] = {
        enabled: saved.enabled,
        clientId: saved.clientId ?? null,
        clientSecretConfigured: hasEncryptedMaterial(saved.clientSecretEncrypted),
        source: "saved",
        ...microsoftTenant(id, saved.tenantId),
      };
      continue;
    }
    const envProvider = environmentProviders.get(id);
    if (envProvider) {
      projected[id] = {
        enabled: true,
        clientId: envProvider.clientId,
        clientSecretConfigured: true,
        source: "env",
        ...microsoftTenant(id, envProvider.tenantId),
      };
    } else {
      projected[id] = {
        enabled: false,
        clientId: null,
        clientSecretConfigured: false,
        source: "none",
        ...microsoftTenant(id, null),
      };
    }
  }
  return projected;
}

export async function resolveEffectiveSocialAuthProviders(
  stored: unknown,
  environment: SocialAuthEnvironment = process.env,
): Promise<SocialAuthProvider[]> {
  const savedEntries = normalizeStoredSocialAuth(stored) ?? {};
  const environmentProviders = new Map(loadSocialAuthProviders(environment).map((provider) => [provider.id, provider]));
  const providers: SocialAuthProvider[] = [];
  for (const id of SOCIAL_AUTH_PROVIDER_IDS) {
    const saved = savedEntries[id];
    if (!saved) {
      const envProvider = environmentProviders.get(id);
      if (envProvider) providers.push(envProvider);
      continue;
    }
    if (saved.enabled === false) continue;
    const clientId = trimmedNonEmpty(saved.clientId);
    const encrypted = saved.clientSecretEncrypted;
    if (saved.enabled !== true || !clientId || !hasEncryptedMaterial(encrypted)) continue;
    try {
      const clientSecret = await localEncryptedProvider.resolveVersion({ material: encrypted.material, externalRef: null });
      const tenantId = id === "microsoft" ? sanitizeSavedMicrosoftTenantId(saved.tenantId) : undefined;
      providers.push({
        id,
        label: PROVIDER_LABELS[id],
        clientId,
        clientSecret,
        ...(tenantId ? { tenantId } : {}),
      });
    } catch {
      // Corrupt or undecryptable saved credentials fail closed and never fall back to env.
    }
  }
  return providers;
}

export function redactSocialAuthPatchForAudit<T extends { socialAuth?: InstanceSocialAuthPatch }>(patch: T): T {
  const redactedSocialAuth: InstanceSocialAuthPatch = { ...patch.socialAuth };
  for (const id of SOCIAL_AUTH_PROVIDER_IDS) {
    const entry = redactedSocialAuth[id];
    if (entry && typeof entry.clientSecret === "string" && entry.clientSecret.trim().length > 0) {
      redactedSocialAuth[id] = { ...entry, clientSecret: "[REDACTED]" };
    }
  }
  return { ...patch, ...(patch.socialAuth ? { socialAuth: redactedSocialAuth } : {}) } as T;
}
