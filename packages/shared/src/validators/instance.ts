import { z } from "zod";
import {
  instanceDiskRetentionSettingsSchema,
  patchInstanceDiskRetentionSettingsSchema,
} from "./disk-retention.js";

/** 판단(Jev) 엔드포인트 오버라이드 — http(s) 만, userinfo/query/fragment 금지, 2048자 이하. null 은 해제. */
export const judgmentBaseUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  }, "judgment base URL must be http(s) without userinfo, query, or fragment")
  .nullable();

/** 판단(Jev) 모델 오버라이드 — 1~200자, [A-Za-z0-9._:/-]. null 은 해제(정의별 모델로 복귀). */
export const judgmentModelIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._:/-]+$/, "judgment model id contains invalid characters")
  .nullable();

export const llmStructuredProviderIdSchema = z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/);
export const recoveryAnalystProviderIdSchema = llmStructuredProviderIdSchema.nullable();
/** recovery 오버라이드 문자열 — trim 후 1~200자, URL/모델 토큰 문자만 허용. null 은 해제. */
export const recoveryOverrideStringSchema = z.string().trim().min(1).max(200)
  .regex(/^[A-Za-z0-9._:/-]+$/, "recovery override string contains invalid characters").nullable();
export const llmStructuredProviderNameSchema = z.string().trim().min(1).max(80)
  .refine((value) => !/[\r\n\0]/.test(value), "Control characters not allowed");
const llmStructuredApiKeySchema = z.string().trim().min(1).max(512)
  .refine((value) => !/[\r\n\0]/.test(value), "Control characters not allowed").nullable();
const requiredBaseUrlSchema = judgmentBaseUrlSchema.refine(
  (value): value is string => typeof value === "string" && value.length > 0, "Base URL is required",
);
export const llmStructuredProviderFieldsSchema = z.object({
  id: llmStructuredProviderIdSchema,
  name: llmStructuredProviderNameSchema,
  baseUrl: requiredBaseUrlSchema,
  model: judgmentModelIdSchema.optional(),
});
export const llmStructuredProviderPatchItemSchema = llmStructuredProviderFieldsSchema.extend({
  apiKey: llmStructuredApiKeySchema.optional(),
}).strict();
export const llmStructuredTestConnectionSchema = z.object({
  providerId: llmStructuredProviderIdSchema.optional(),
  baseUrl: requiredBaseUrlSchema,
  apiKey: llmStructuredApiKeySchema.optional(),
}).strict();
export type LlmStructuredTestConnectionInput = z.infer<typeof llmStructuredTestConnectionSchema>;

/** 모델 가시성 숨김 목록 — 최대 200개, 각 항목 trim 후 1~160자, 중복 제거(첫 등장 순 유지). */
export const hiddenModelsSchema = z.array(z.string().max(160)).max(200).transform((items) => {
  const seen = new Set<string>();
  for (const item of items) {
    const value = item.trim();
    if (value) seen.add(value);
  }
  return [...seen];
});
/** 프롬프트 캐시 TTL 정책 — "default" 는 기본 TTL, "5m"/"1h" 는 명시 TTL. */
export const promptCacheTtlSchema = z.enum(["default", "5m", "1h"]);
/** 제공자 계정 풀 선택 전략. */
export const providerAccountPoolStrategySchema = z.enum(["earliest_reset", "round_robin", "manual"]);

export const socialAuthProviderPublicConfigSchema = z.object({
  enabled: z.boolean(),
  clientId: z.string().nullable(),
  clientSecretConfigured: z.boolean(),
  tenantId: z.string().nullable().optional(),
  source: z.enum(["saved", "env", "none"]),
}).strict();

export const instanceSocialAuthSettingsSchema = z.object({
  google: socialAuthProviderPublicConfigSchema.optional(),
  github: socialAuthProviderPublicConfigSchema.optional(),
  microsoft: socialAuthProviderPublicConfigSchema.optional(),
  kakao: socialAuthProviderPublicConfigSchema.optional(),
  naver: socialAuthProviderPublicConfigSchema.optional(),
}).strict();

export const instanceSetupChecklistSettingsSchema = z.object({
  skipSocialAuth: z.boolean().optional(),
  skipTeamInvite: z.boolean().optional(),
  dismissedAt: z.string().nullable().optional(),
}).strict();

export const socialAuthProviderPatchSchema = z.object({
  enabled: z.boolean().optional(),
  clientId: z.string().nullable().optional(),
  clientSecret: z.string().nullable().optional(),
  tenantId: z.string().nullable().optional(),
}).strict();

export const instanceSocialAuthPatchSchema = z.object({
  google: socialAuthProviderPatchSchema.nullable().optional(),
  github: socialAuthProviderPatchSchema.nullable().optional(),
  microsoft: socialAuthProviderPatchSchema.nullable().optional(),
  kakao: socialAuthProviderPatchSchema.nullable().optional(),
  naver: socialAuthProviderPatchSchema.nullable().optional(),
}).strict();

const noControlChars = (value: string) => !/[\r\n\0]/.test(value);
const smtpPortSchema = z.number().int().min(1).max(65535);
const smtpHostSchema = z.string().max(255)
  .refine(noControlChars, "Control characters not allowed")
  .refine((value) => value.trim() === "" || !/\s/.test(value.trim()), "SMTP host must not contain whitespace");
const smtpHeaderSafeSchema = (max: number) => z.string().max(max)
  .refine(noControlChars, "Control characters not allowed");

export const instanceEmailDeliverySourceSchema = z.enum(["saved", "env", "none"]);

export const instanceEmailDeliveryConfigSchema = z.object({
  enabled: z.boolean(),
  host: z.string().nullable(),
  port: smtpPortSchema,
  secure: z.boolean(),
  from: z.string().nullable(),
  user: z.string().nullable(),
  passwordConfigured: z.boolean(),
  source: instanceEmailDeliverySourceSchema,
}).strict();

export const patchEmailDeliverySchema = z.object({
  enabled: z.boolean().optional(),
  host: smtpHostSchema.nullable().optional(),
  port: smtpPortSchema.optional(),
  secure: z.boolean().optional(),
  from: smtpHeaderSafeSchema(320).nullable().optional(),
  user: smtpHeaderSafeSchema(320).nullable().optional(),
  password: smtpHeaderSafeSchema(512).nullable().optional(),
}).strict();

export const instanceAuthMethodsSettingsSchema = z.object({
  emailPassword: z.object({ enabled: z.boolean() }).strict(),
  emailOtp: z.object({ enabled: z.boolean() }).strict(),
}).strict();

export const patchAuthMethodsSchema = z.object({
  emailPassword: z.object({ enabled: z.boolean().optional() }).strict().optional(),
  emailOtp: z.object({ enabled: z.boolean().optional() }).strict().optional(),
}).strict();

export const testEmailDeliverySchema = z.object({
  recipientEmail: z.string().trim().email().max(320).optional(),
  draft: patchEmailDeliverySchema.optional(),
}).strict();

export const instanceGeneralSettingsSchema = z.object({
  censorUsernameInLogs: z.boolean().default(false),
  judgmentBaseUrl: judgmentBaseUrlSchema.optional(),
  judgmentModelId: judgmentModelIdSchema.optional(),
  judgmentApiKeyConfigured: z.boolean().optional(),
  llmStructuredBaseUrl: judgmentBaseUrlSchema.optional(),
  llmStructuredModel: judgmentModelIdSchema.optional(),
  llmStructuredApiKeyConfigured: z.boolean().optional(),
  llmStructuredProviders: z.array(llmStructuredProviderFieldsSchema.extend({
    model: judgmentModelIdSchema.unwrap().optional(),
    apiKeyConfigured: z.boolean(),
  }).strict()).max(20).optional(),
  llmStructuredDefaultProviderId: llmStructuredProviderIdSchema.optional(),
  recoveryAnalystProviderId: recoveryAnalystProviderIdSchema.optional(),
  recoveryAnalystModel: recoveryOverrideStringSchema.optional(),
  recoveryTurnModel: recoveryOverrideStringSchema.optional(),
  recoveryTurnProvider: recoveryOverrideStringSchema.optional(),
  recoveryTurnThinking: recoveryOverrideStringSchema.optional(),
  hiddenModels: hiddenModelsSchema.optional(),
  promptCacheTtl: promptCacheTtlSchema.optional(),
  providerAccountPoolStrategy: providerAccountPoolStrategySchema.optional(),
  diskRetention: instanceDiskRetentionSettingsSchema.optional(),
  socialAuth: instanceSocialAuthSettingsSchema.optional(),
  emailDelivery: instanceEmailDeliveryConfigSchema.optional(),
  authMethods: instanceAuthMethodsSettingsSchema.optional(),
  setupChecklist: instanceSetupChecklistSettingsSchema.optional(),
}).strict();

export const patchInstanceGeneralSettingsSchema = instanceGeneralSettingsSchema
  .omit({
    llmStructuredApiKeyConfigured: true,
    judgmentApiKeyConfigured: true,
    llmStructuredProviders: true,
    diskRetention: true,
    emailDelivery: true,
    authMethods: true,
  })
  .partial()
  .extend({
    // 판단(Jev) API 키 — 문자열은 저장 시 암호화, null 은 해제, undefined 는 기존값 보존.
    // 원문 키는 저장·응답·활동 로그 어디에도 평문으로 남지 않는다.
    judgmentApiKey: llmStructuredApiKeySchema.optional(),
    llmStructuredApiKey: llmStructuredApiKeySchema.optional(),
    llmStructuredProviders: z.array(llmStructuredProviderPatchItemSchema).max(20)
      .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, "Provider IDs must be unique").optional(),
    llmStructuredDefaultProviderId: llmStructuredProviderIdSchema.nullable().optional(),
    diskRetention: patchInstanceDiskRetentionSettingsSchema.nullable().optional(),
    socialAuth: instanceSocialAuthPatchSchema.optional(),
    emailDelivery: patchEmailDeliverySchema.nullable().optional(),
    authMethods: patchAuthMethodsSchema.optional(),
    setupChecklist: instanceSetupChecklistSettingsSchema.optional(),
  });

export const instanceExperimentalSettingsSchema = z.object({
  enableIsolatedWorkspaces: z.boolean().default(false),
  autoRestartDevServerWhenIdle: z.boolean().default(false),
  enableHeartbeatFinalizationV1: z.boolean().default(false),
  // [run-terminal-boundary v1] 종결 경계(원인 스탬프 결정·회복 게이트·권한 CAS·스코프 정지) 스위치.
  //   기본 off = legacy 종결 경로와 바이트 동등.
  enableRunTerminalBoundaryV1: z.boolean().default(false),
  // [run-reopen-guard v1] 종결 run 재오픈 가드 — 관측 사실(재계산·즉시 재평가)만으로 종결 run 을
  //   running 으로 부활시키지 않고, 재개는 상태 CAS + 권한버전 범프로만 허용한다.
  //   기본 off = legacy 재개/재계산 경로와 바이트 동등.
  enableRunReopenGuardV1: z.boolean().default(false),
  // [run-recovery-service v1] 종결 실행 공식 복구 스위치 — 기본 off(fail-closed). 서버는
  //   reopenGuard 와 함께 켜졌을 때만 활성 판정(가드 off 시 legacy 경로와 소비 기록이 어긋남).
  enableRunRecoveryServiceV1: z.boolean().default(false),
  // [work-product binding v1 — 스테이지 A] 실행 단위 산출물 핀 — 기본 off(fail-closed,
  //   off 면 기존 대표 우선 재해석 경로를 그대로 둔다).
  enableWorkProductBindingV1: z.boolean().default(false),
  // [P2 측정 롤아웃] 사람 큐레이션 패턴 카드의 스텝 디스패치 주입 스위치. 기본 off = 주입 없음(fail-closed).
  //   on이어도 결정론적 그룹 배정(50/50)의 injection 군에만 주입되고 스텝런 메타데이터에 기록된다.
  enableKnowledgePatternInjection: z.boolean().default(false),
  // [qa-rebind recovery v1] QA 재바인드 자동 복구 — 기본 off(fail-closed). 회사 목록은 부분 롤아웃용.
  enableQaRebindRecoveryV1: z.boolean().default(false),
  enableQaRebindRecoveryCompanyIdsV1: z.array(z.string().uuid()).default([]),
  // [workproduct selector-reject v1 — 소비 하드닍 4단계] selector 없는 타-단계 참조 소비의 명시 거부.
  // 기본 off(fail-open — 폴백 핀 감사만 축적). 회사 목록은 부분 롤아웃용. 읽기 경로는
  // services/workflow/workproduct-selector-reject-flag.ts (raw jsonb, 부재·불량 fail-open).
  enableWorkProductSelectorRejectV1: z.boolean().default(false),
  enableWorkProductSelectorRejectCompanyIdsV1: z.array(z.string().uuid()).default([]),
  // Broad search release: matching company, mission, or running agent grants access; empty lists deny.
  broadSearchAllowedCompanyIdsV1: z.array(z.string().uuid()).default([]),
  broadSearchAllowedMissionIdsV1: z.array(z.string().uuid()).default([]),
  broadSearchAllowedAgentIdsV1: z.array(z.string().uuid()).default([]),
  // [stale-source wakeup v1] 주기 감독의 stale in_progress+종결 실패 런 자동 깨움 — 기본 off(진단만).
  //   미션 목록은 부분 롤아웃용. 플래그와 무관하게 같은 진단 임계 반복+구조화 판정이면 자동 허용된다.
  enableStaleSourceIssueWakeupV1: z.boolean().default(false),
  staleSourceIssueWakeupAllowedMissionIdsV1: z.array(z.string().uuid()).default([]),
  // [resume review-relief v1] 실패 런 resume preview 의 보수 검토 차단 완화 — 기본 off(fail-closed,
  //   off 면 기존 차단 목록과 동일). 사람 승인(해소 결정+continuation accepted) 또는 #720 stuck
  //   판정이 성립한 미션에서 정책 매니페스트 미등록·선행 산출물 미검증·종말 스텝 owner 잔재를
  //   경고로 낮춘다. external effect 미확인 스텝은 사람 승인이 있을 때만 완화되고, 활성 실행·
  //   활성 자원·예산 차단은 그대로 유지된다. 미션 목록은 부분 롤아웃용.
  enableResumeReviewReliefV1: z.boolean().default(false),
  resumeReviewReliefAllowedMissionIdsV1: z.array(z.string().uuid()).default([]),
}).strict();

export const patchInstanceExperimentalSettingsSchema = instanceExperimentalSettingsSchema.partial();

export type InstanceGeneralSettings = z.infer<typeof instanceGeneralSettingsSchema>;
export type PatchInstanceGeneralSettings = z.infer<typeof patchInstanceGeneralSettingsSchema>;
export type InstanceExperimentalSettings = z.infer<typeof instanceExperimentalSettingsSchema>;
export type PatchInstanceExperimentalSettings = z.infer<typeof patchInstanceExperimentalSettingsSchema>;
