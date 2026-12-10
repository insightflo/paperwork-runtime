import type {
  InstanceExperimentalSettings,
  InstanceGeneralSettings,
  PatchInstanceGeneralSettings,
  PatchInstanceExperimentalSettings,
} from "@paperwork/shared";
import type {
  DiskRetentionPolicyName,
  DiskRetentionRunReport,
  DiskStorageBreakdownReport,
  InstanceDiskRetentionStatusResponse,
  PatchInstanceDiskRetentionSettings,
} from "@paperwork/shared/types/disk-retention";
import type {
  CliRuntimeId,
  InstanceAuthMethodsPatch,
  InstanceAuthMethodsSettings,
  InstanceEmailDeliveryConfig,
  InstanceEmailDeliveryPatch,
  InstanceEmailDeliverySource,
  PiCliActionResult,
  PiCliStatusSnapshot,
  TestEmailDeliveryInput,
} from "@paperwork/shared/types/instance";
import type { LoginActionPlan, ProviderAuthId, ProviderAuthStatus } from "../components/ProviderAuthPanel";
import { api } from "./client";

// The shared package defines this response but does not export it from its root.
export interface LlmStructuredConnectionTestResult {
  ok: boolean;
  statusCode?: number;
  latencyMs: number;
  models: string[];
  error?: string;
}

/** GET /instance/settings/usage-limit-gate 한 건(어댑터·프로바이더·모델 단위 홀드). 서버 usage-limit-gate 서비스와 동형. */
export interface UsageLimitEntrySnapshot {
  adapterType: string | null;
  provider: string | null;
  model: string | null;
  kind: "limit" | "failed";
  resetsAtMs: number;
  reason: string | null;
}

/** [stage28-w2] 현재 쿼터 제한·실패 쿨다운 홀드의 읽기 전용 스냅샷. */
export interface UsageLimitGateSnapshot {
  limitedModels: UsageLimitEntrySnapshot[];
  failedModels: UsageLimitEntrySnapshot[];
}

export type PromptCacheTtl = "default" | "5m" | "1h";
export type ProviderAccountPoolStrategy = "earliest_reset" | "round_robin" | "manual";

export type SocialAuthProviderId = "google" | "github" | "microsoft" | "kakao" | "naver";
export type SocialAuthProviderSource = "saved" | "env" | "none";

export interface SocialAuthProviderPublicConfig {
  enabled: boolean;
  clientId: string | null;
  clientSecretConfigured: boolean;
  tenantId?: string | null;
  source: SocialAuthProviderSource;
}

export type InstanceSocialAuthSettings = Partial<Record<SocialAuthProviderId, SocialAuthProviderPublicConfig>>;

export interface SocialAuthProviderPatch {
  enabled?: boolean;
  clientId?: string | null;
  clientSecret?: string | null;
  tenantId?: string | null;
}

export type InstanceSocialAuthPatch = Partial<Record<SocialAuthProviderId, SocialAuthProviderPatch | null>>;

export type {
  InstanceAuthMethodsPatch,
  InstanceAuthMethodsSettings,
  InstanceEmailDeliveryConfig,
  InstanceEmailDeliveryPatch,
  InstanceEmailDeliverySource,
  TestEmailDeliveryInput,
};

export type InstanceEmailDeliveryStatus = InstanceEmailDeliveryConfig & {
  decryptFailed?: boolean;
};

export interface InstanceSetupChecklistSettings {
  skipSocialAuth?: boolean;
  skipTeamInvite?: boolean;
  dismissedAt?: string | null;
}

export function buildSocialCallbackUrl(providerId: SocialAuthProviderId, origin?: string): string {
  const raw =
    origin !== undefined
      ? origin
      : typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "";
  const resolvedOrigin = raw.replace(/\/+$/, "");
  return `${resolvedOrigin}/api/auth/callback/${providerId}`;
}

/**
 * [stage28-w2] W1(stage28/w1-account-pool)이 packages/shared 에 추가할 필드의 UI 로컬 교집합 타입.
 * W1 병합 전에도 이 워크트리가 독립적으로 컴파일되도록 하며, 병합 후 shared 타입으로 흡수 예정.
 */
export type UsageLimitGateGeneralSettings = InstanceGeneralSettings & {
  hiddenModels?: string[];
  promptCacheTtl?: PromptCacheTtl;
  providerAccountPoolStrategy?: ProviderAccountPoolStrategy;
  socialAuth?: InstanceSocialAuthSettings;
  emailDelivery?: InstanceEmailDeliveryStatus;
  authMethods?: InstanceAuthMethodsSettings;
  setupChecklist?: InstanceSetupChecklistSettings;
  reloadWarning?: string;
};
export type UsageLimitGateGeneralSettingsPatch = PatchInstanceGeneralSettings & {
  hiddenModels?: string[];
  promptCacheTtl?: PromptCacheTtl;
  providerAccountPoolStrategy?: ProviderAccountPoolStrategy;
  socialAuth?: InstanceSocialAuthPatch;
  emailDelivery?: InstanceEmailDeliveryPatch | null;
  authMethods?: InstanceAuthMethodsPatch;
  setupChecklist?: InstanceSetupChecklistSettings;
};

export const instanceSettingsApi = {
  getGeneral: () =>
    api.get<UsageLimitGateGeneralSettings>("/instance/settings/general"),
  updateGeneral: (patch: UsageLimitGateGeneralSettingsPatch) =>
    api.patch<UsageLimitGateGeneralSettings>("/instance/settings/general", patch),
  getUsageLimitGate: () => api.get<UsageLimitGateSnapshot>("/instance/settings/usage-limit-gate"),
  testLlmStructuredConnection: (input: { providerId?: string; baseUrl: string; apiKey?: string }) =>
    api.post<LlmStructuredConnectionTestResult>("/instance/settings/general/llm-structured/test", input),
  testEmailDelivery: (payload: TestEmailDeliveryInput) =>
    api.post<{ ok: boolean }>("/instance/settings/general/email/test", payload),
  getPiCliStatus: () =>
    api.get<PiCliStatusSnapshot>("/instance/settings/general/pi-cli/status"),
  syncPiCli: (input?: { direction?: "both" | "to_pi" | "from_pi" }) =>
    api.post<PiCliActionResult>("/instance/settings/general/pi-cli/sync", input ?? { direction: "both" }),
  updatePiCli: (input: { runtimeId?: CliRuntimeId; target: "self" | "models" }) =>
    api.post<PiCliActionResult>("/instance/settings/general/pi-cli/update", input),
  logoutPiCliProvider: (input: { runtimeId?: CliRuntimeId; providerId: string }) =>
    api.post<PiCliActionResult>("/instance/settings/general/pi-cli/logout", input),
  getExperimental: () =>
    api.get<InstanceExperimentalSettings>("/instance/settings/experimental"),
  updateExperimental: (patch: PatchInstanceExperimentalSettings) =>
    api.patch<InstanceExperimentalSettings>("/instance/settings/experimental", patch),
  getProviderAuth: () =>
    api.get<{ providers: ProviderAuthStatus[] }>("/instance/settings/general/provider-auth"),
  getProviderLoginPlan: (provider: ProviderAuthId) =>
    api
      .get<{ plan: LoginActionPlan }>(
        `/instance/settings/general/provider-auth/${encodeURIComponent(provider)}/login-plan`,
      )
      .then((res) => res.plan),
  getDiskRetention: () =>
    api.get<InstanceDiskRetentionStatusResponse>("/instance/settings/retention"),
  getDiskStorageBreakdown: (refresh = false) =>
    api.get<DiskStorageBreakdownReport>(
      refresh ? "/instance/settings/retention/storage?refresh=1" : "/instance/settings/retention/storage",
    ),
  updateDiskRetention: (patch: PatchInstanceDiskRetentionSettings) =>
    api.patch<{ effective: InstanceDiskRetentionStatusResponse["effective"] }>(
      "/instance/settings/retention",
      patch,
    ),
  runDiskRetention: (input: { dryRun: boolean; policies?: DiskRetentionPolicyName[] }) =>
    api.post<DiskRetentionRunReport>("/instance/settings/retention/run", input),
};
