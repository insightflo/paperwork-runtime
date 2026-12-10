import { useMemo, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { authApi, type SocialAuthProvider } from "@/api/auth";
import { api } from "@/api/client";
import type { InstanceAuthMethodsSettings, InstanceEmailDeliveryStatus } from "@/api/instanceSettings";
import { issuesApi } from "@/api/issues";
import { missionsApi } from "@/api/missions";
import { useCompany } from "@/context/CompanyContext";
import { useWorkspaceCapabilities } from "@/hooks/useWorkspaceCapabilities";
import { queryKeys } from "@/lib/queryKeys";

export type WorkspaceSetupStepId = "workspace" | "auth" | "agent" | "mission" | "team";
export type WorkspaceSetupStepStatus = "completed" | "active" | "upcoming";
export interface SetupChecklistFlags { skipSocialAuth?: boolean; skipTeamInvite?: boolean; dismissedAt?: string | null; }
export interface GoogleOAuthQuickSetupPayload { clientId: string; clientSecret: string; }
export interface WorkspaceSetupStep {
  id: WorkspaceSetupStepId; index: number; title: string; description: string;
  subtitle: string; status: WorkspaceSetupStepStatus; completed: boolean; ctaLabel: string;
}
export interface WorkspaceSetupProgressInput {
  hasCompany: boolean; companyName?: string | null; socialProviders: ReadonlyArray<SocialAuthProvider>;
  skipSocialAuth?: boolean; emailDeliveryReady?: boolean; emailOtpEnabled?: boolean;
  agentCount: number; firstAgentName?: string | null;
  workItemCount: number; memberCount: number; skipTeamInvite?: boolean;
}
export interface WorkspaceSetupProgress {
  steps: WorkspaceSetupStep[]; completedCount: number; totalCount: 5;
  progressPercent: number; isComplete: boolean; nextActiveStepId: WorkspaceSetupStepId | null;
}
interface SetupGeneralSettingsSnapshot {
  setupChecklist?: SetupChecklistFlags | null;
  emailDelivery?: InstanceEmailDeliveryStatus | null;
  authMethods?: InstanceAuthMethodsSettings | null;
}

function isEmailDeliveryReady(cfg?: InstanceEmailDeliveryStatus | null): boolean {
  if (!cfg || cfg.decryptFailed) return false;
  if (cfg.source === "env") return true;
  return cfg.source === "saved" && Boolean(cfg.enabled && cfg.host && cfg.from && (!cfg.user || cfg.passwordConfigured));
}

export const SETUP_CHECKLIST_STORAGE_KEY = "paperwork.setup.checklist.v1";
const EMPTY_JSON = "{}";
const listeners = new Set<() => void>();

function readLocalRaw(): string {
  try { return window.localStorage.getItem(SETUP_CHECKLIST_STORAGE_KEY) ?? EMPTY_JSON; } catch { return EMPTY_JSON; }
}

export function readLocalSetupChecklist(): SetupChecklistFlags {
  try {
    const parsed: unknown = JSON.parse(readLocalRaw());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    return {
      skipSocialAuth: rec.skipSocialAuth === true,
      skipTeamInvite: rec.skipTeamInvite === true,
      dismissedAt: typeof rec.dismissedAt === "string" ? rec.dismissedAt : null,
    };
  } catch { return {}; }
}

function writeLocalSetupChecklist(patch: SetupChecklistFlags): SetupChecklistFlags {
  const next: SetupChecklistFlags = { ...readLocalSetupChecklist(), ...patch };
  try { window.localStorage.setItem(SETUP_CHECKLIST_STORAGE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  for (const listener of listeners) listener();
  return next;
}

function subscribeLocalChecklist(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => { if (e.key === null || e.key === SETUP_CHECKLIST_STORAGE_KEY) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function computeWorkspaceSetupSteps(input: WorkspaceSetupProgressInput): WorkspaceSetupProgress {
  const hasSocial = input.socialProviders.length > 0;
  const hasEmailDelivery = Boolean(input.emailDeliveryReady);
  const hasEmailOtp = Boolean(input.emailOtpEnabled);
  const labels = input.socialProviders.map((p) => p.label).filter(Boolean);
  const socialSubtitle = input.socialProviders.length === 1 && input.socialProviders[0]?.id === "google"
    ? "Google 소셜 로그인 활성"
    : `${labels.join(", ")} 소셜 로그인 활성`;
  const authSubtitle = hasSocial
    ? hasEmailDelivery
      ? `${socialSubtitle} · ${hasEmailOtp ? "SMTP/OTP 활성" : "SMTP 활성"}`
      : socialSubtitle
    : hasEmailDelivery && hasEmailOtp
      ? "SMTP 메일 서버 · 이메일 인증 코드(OTP) 활성"
      : hasEmailDelivery
        ? "SMTP 메일 서버 활성 · Google OAuth 추가 가능"
        : hasEmailOtp
          ? "이메일 인증 코드(OTP) 활성"
          : input.skipSocialAuth
            ? "이메일 로그인만 사용 확인됨"
            : "현재 이메일 로그인만 사용 중 · SMTP / Google OAuth 연결 가능";
  const agentSubtitle = input.agentCount > 0
    ? input.firstAgentName
      ? input.agentCount > 1 ? `${input.firstAgentName} 외 ${input.agentCount - 1}명 준비됨` : `${input.firstAgentName} 1명 준비됨`
      : `에이전트 ${input.agentCount}명 준비됨`
    : "실행할 첫 AI 에이전트를 등록하세요";
  const teamSubtitle = input.memberCount > 1
    ? `팀원 ${input.memberCount}명 참여 중`
    : input.skipTeamInvite ? "혼자 사용 확인됨" : "협업 멤버를 초대하고 역할을 설정하세요";

  const raw: Array<Omit<WorkspaceSetupStep, "index" | "status">> = [
    {
      id: "workspace", title: "워크스페이스 생성", ctaLabel: "워크스페이스 만들기", completed: input.hasCompany,
      description: "에이전트와 미션이 동작할 첫 작업 공간을 만듭니다.",
      subtitle: input.hasCompany ? `${input.companyName ?? "기본"} 워크스페이스 활성` : "첫 회사를 만들어 작업 공간을 시작하세요",
    },
    {
      id: "auth", title: "Google 소셜 로그인 설정", ctaLabel: "Google 로그인 설정",
      completed: hasSocial || hasEmailDelivery || hasEmailOtp || Boolean(input.skipSocialAuth),
      description: "SMTP 이메일 서버(OTP·비밀번호 복구) 또는 Google OAuth를 연결해 로그인을 구성합니다.", subtitle: authSubtitle,
    },
    {
      id: "agent", title: "첫 AI 에이전트 연결", ctaLabel: "에이전트 연결", completed: input.agentCount > 0,
      description: "실제 작업을 수행할 첫 AI 에이전트를 등록하고 준비합니다.", subtitle: agentSubtitle,
    },
    {
      id: "mission", title: "첫 작업 실행 및 승인 규칙 확인", ctaLabel: "첫 미션 만들기", completed: input.workItemCount > 0,
      description: "첫 미션이나 작업을 만들고 승인·거버넌스 규칙을 점검합니다.",
      subtitle: input.workItemCount > 0 ? `미션·작업 ${input.workItemCount}건 진행 기록 있음` : "첫 미션이나 작업을 만들고 승인 규칙을 확인하세요",
    },
    {
      id: "team", title: "팀원 초대 및 권한 확인", ctaLabel: "팀원 초대", completed: input.memberCount > 1 || Boolean(input.skipTeamInvite),
      description: "협업 멤버를 초대하거나 단독 운영을 확인해 설정을 마무리합니다.", subtitle: teamSubtitle,
    },
  ];
  const nextActiveStepId = raw.find((s) => !s.completed)?.id ?? null;
  const steps: WorkspaceSetupStep[] = raw.map((s, index) => ({
    ...s, index, status: s.completed ? "completed" : s.id === nextActiveStepId ? "active" : "upcoming",
  }));
  const completedCount = steps.filter((s) => s.completed).length;
  return { steps, completedCount, totalCount: 5, progressPercent: Math.round((completedCount / 5) * 100), isComplete: completedCount === 5, nextActiveStepId };
}

export function useWorkspaceSetupProgress() {
  const companyCtx = useCompany();
  const companies = companyCtx.companies ?? [];
  const selectedCompanyId = companyCtx.selectedCompanyId ?? null;
  const selectedCompany = companyCtx.selectedCompany ?? null;
  const capabilities = useWorkspaceCapabilities(selectedCompanyId);
  const canManageInstanceSettings = capabilities.isLocalImplicit || capabilities.isInstanceAdmin;
  const canManageMembers = canManageInstanceSettings || capabilities.can("members:manage");
  const localRaw = useSyncExternalStore(subscribeLocalChecklist, readLocalRaw, () => EMPTY_JSON);
  const localFlags = useMemo(() => readLocalSetupChecklist(), [localRaw]);

  const providersQ = useQuery({ queryKey: queryKeys.auth.providers, queryFn: () => authApi.getSocialProviders(), staleTime: 60_000, retry: false });
  const generalQ = useQuery({
    queryKey: queryKeys.instance.generalSettings,
    queryFn: () => api.get<SetupGeneralSettingsSnapshot>("/instance/settings/general"),
    enabled: canManageInstanceSettings, staleTime: 60_000, retry: false,
  });
  const agentsQ = useQuery({
    queryKey: selectedCompanyId ? queryKeys.agents.list(selectedCompanyId) : ["agents", "__setup_none__"],
    queryFn: () => agentsApi.list(selectedCompanyId!), enabled: Boolean(selectedCompanyId), staleTime: 30_000, retry: false,
  });
  const missionsQ = useQuery({
    queryKey: selectedCompanyId ? queryKeys.missions.list(selectedCompanyId) : ["missions", "__setup_none__"],
    queryFn: () => missionsApi.list(selectedCompanyId!), enabled: Boolean(selectedCompanyId), staleTime: 30_000, retry: false,
  });
  const issuesQ = useQuery({
    queryKey: selectedCompanyId ? queryKeys.issues.list(selectedCompanyId, { limit: "20" }) : ["issues", "__setup_none__"],
    queryFn: () => issuesApi.list(selectedCompanyId!, { limit: 20 }), enabled: Boolean(selectedCompanyId), staleTime: 30_000, retry: false,
  });
  const membersQ = useQuery({
    queryKey: selectedCompanyId ? queryKeys.access.members(selectedCompanyId) : ["access", "members", "__setup_none__"],
    queryFn: () => accessApi.listMembers(selectedCompanyId!), enabled: Boolean(selectedCompanyId) && canManageMembers, staleTime: 60_000, retry: false,
  });

  const serverFlags = generalQ.data?.setupChecklist ?? null;
  const checklistFlags = useMemo<SetupChecklistFlags>(() => ({
    skipSocialAuth: Boolean(serverFlags?.skipSocialAuth || localFlags.skipSocialAuth),
    skipTeamInvite: Boolean(serverFlags?.skipTeamInvite || localFlags.skipTeamInvite),
    dismissedAt: serverFlags?.dismissedAt ?? localFlags.dismissedAt ?? null,
  }), [serverFlags, localFlags]);
  const socialProviders = providersQ.data ?? [];
  const emailDeliveryReady = isEmailDeliveryReady(generalQ.data?.emailDelivery);
  const emailOtpEnabled = Boolean(generalQ.data?.authMethods?.emailOtp?.enabled);
  const activeAgents = useMemo(() => (agentsQ.data ?? []).filter((a) => a.status !== "terminated"), [agentsQ.data]);
  const progress = useMemo(() => computeWorkspaceSetupSteps({
    hasCompany: companies.length > 0 || Boolean(selectedCompany),
    companyName: selectedCompany?.name ?? companies[0]?.name ?? null,
    socialProviders, skipSocialAuth: checklistFlags.skipSocialAuth,
    emailDeliveryReady, emailOtpEnabled,
    agentCount: activeAgents.length, firstAgentName: activeAgents[0]?.name ?? null,
    workItemCount: (missionsQ.data?.length ?? 0) + (issuesQ.data?.length ?? 0),
    memberCount: membersQ.data?.length ?? (selectedCompany ? 1 : 0),
    skipTeamInvite: checklistFlags.skipTeamInvite,
  }), [companies, selectedCompany, socialProviders, checklistFlags, emailDeliveryReady, emailOtpEnabled, activeAgents, missionsQ.data, issuesQ.data, membersQ.data]);

  return { ...progress, isLoading: providersQ.isLoading || agentsQ.isLoading, canManageInstanceSettings, canManageMembers, socialProviders, checklistFlags, selectedCompanyId, selectedCompany };
}

export async function saveGoogleOAuthQuickSetup(payload: GoogleOAuthQuickSetupPayload): Promise<void> {
  await api.patch("/instance/settings/general", {
    socialAuth: { google: { enabled: true, clientId: payload.clientId.trim(), clientSecret: payload.clientSecret.trim() } },
  });
}

export async function saveSetupChecklistFlag(patch: SetupChecklistFlags, canManageInstanceSettings: boolean): Promise<SetupChecklistFlags> {
  const next = writeLocalSetupChecklist(patch);
  if (canManageInstanceSettings) await api.patch("/instance/settings/general", { setupChecklist: patch });
  return next;
}
