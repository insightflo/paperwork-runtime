import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Bot, Cpu, HardDrive, KeyRound, ShieldCheck, Users, type LucideIcon } from "lucide-react";
import { authApi } from "@/api/auth";
import { SetupStepGuidePanel } from "@/components/onboarding/SetupStepGuidePanel";
import { WorkspaceSetupCard } from "@/components/onboarding/WorkspaceSetupCard";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useOptionalDialog } from "@/context/DialogContext";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useNavigate } from "@/lib/router";
import {
  saveSetupChecklistFlag, useWorkspaceSetupProgress,
  type WorkspaceSetupStep, type WorkspaceSetupStepId,
} from "@/lib/workspace-setup-steps";

interface QuickShortcutItem { id: string; title: string; description: string; to: string; icon: LucideIcon; }

const QUICK_SHORTCUTS: ReadonlyArray<QuickShortcutItem> = [
  { id: "google-auth", title: "Google 소셜 로그인", description: "OAuth 클라이언트 키를 연결해 로그인 화면에 즉시 반영합니다.", to: "/instance/settings/general?tab=auth", icon: KeyRound },
  { id: "agents", title: "AI 에이전트", description: "작업을 수행할 에이전트를 추가하고 어댑터·모델을 구성합니다.", to: "/agents", icon: Bot },
  { id: "governance", title: "승인·거버넌스 규칙", description: "예산 상한, 승인 게이트, 회사 기본 정책을 점검합니다.", to: "/company/settings", icon: ShieldCheck },
  { id: "team", title: "팀원 초대", description: "협업 멤버를 초대하고 워크스페이스 역할과 권한을 부여합니다.", to: "/access", icon: Users },
  { id: "providers", title: "LLM·프로바이더", description: "모델 공급자 인증과 구조화 추론 엔드포인트를 관리합니다.", to: "/instance/settings/general?tab=providers", icon: Cpu },
  { id: "storage", title: "저장소 설정", description: "작업 산출물과 회사 데이터 저장 경로를 구성합니다.", to: "/company/settings", icon: HardDrive },
];

export function GetStarted() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const dialog = useOptionalDialog();
  const progress = useWorkspaceSetupProgress();
  const [manualStepId, setManualStepId] = useState<WorkspaceSetupStepId | null>(null);
  const [skipPendingStepId, setSkipPendingStepId] = useState<WorkspaceSetupStepId | null>(null);

  useEffect(() => {
    setBreadcrumbs([{ label: "시작하기" }]);
  }, [setBreadcrumbs]);

  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    staleTime: 60_000,
    retry: false,
  });

  const userName = sessionQuery.data?.user?.name?.trim() || null;
  const effectiveStepId: WorkspaceSetupStepId = manualStepId ?? progress.nextActiveStepId ?? "auth";
  const selectedStep = progress.steps.find((s) => s.id === effectiveStepId) ?? progress.steps[0]!;

  function handlePrimaryAction(step: WorkspaceSetupStep) {
    if (step.id === "workspace") {
      if (dialog) dialog.openOnboarding({ initialStep: 1 });
      else navigate("/companies");
      return;
    }
    if (step.id === "auth") {
      setManualStepId("auth");
      const input = document.getElementById("setup-google-client-id");
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    if (step.id === "agent") {
      if (dialog) dialog.openOnboarding({ initialStep: 2, companyId: progress.selectedCompanyId ?? undefined });
      else navigate("/agents");
      return;
    }
    navigate(step.id === "mission" ? "/missions" : "/access");
  }

  async function handleSkipStep(step: WorkspaceSetupStep) {
    if (step.id !== "auth" && step.id !== "team") return;
    setSkipPendingStepId(step.id);
    try {
      const patch = step.id === "auth" ? { skipSocialAuth: true } : { skipTeamInvite: true };
      await saveSetupChecklistFlag(patch, progress.canManageInstanceSettings);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instance.generalSettings }),
        queryClient.invalidateQueries({ queryKey: ["instance-settings", "general"] }),
      ]);
      setManualStepId(null);
    } finally {
      setSkipPendingStepId(null);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-6 lg:py-8">
      <div className="flex items-center justify-between gap-4 border-b border-border pb-3">
        <span className="text-xs font-medium text-muted-foreground">시작하기</span>
        <button
          type="button"
          onClick={() => navigate("/missions")}
          className="inline-flex h-8 items-center rounded-full px-3 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
        >
          나중에 설정
        </button>
      </div>

      <header className="space-y-1.5">
        <h1 className="text-balance text-2xl font-semibold text-foreground sm:text-3xl">
          {userName ? `Paperwork에 오신 것을 환영합니다, ${userName}님` : "Paperwork에 오신 것을 환영합니다"}
        </h1>
        <p className="text-pretty text-sm text-muted-foreground">
          단계별 안내를 따라 인증·에이전트·첫 워크플로를 몇 분 만에 설정하세요.
        </p>
      </header>

      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <WorkspaceSetupCard
          steps={progress.steps}
          completedCount={progress.completedCount}
          totalCount={progress.totalCount}
          progressPercent={progress.progressPercent}
          selectedStepId={selectedStep.id}
          onSelectStep={setManualStepId}
          onPrimaryAction={handlePrimaryAction}
          onSkipStep={handleSkipStep}
          skipPendingStepId={skipPendingStepId}
        />
        <SetupStepGuidePanel
          step={selectedStep}
          canManageInstanceSettings={progress.canManageInstanceSettings}
          socialProviders={progress.socialProviders}
          selectedCompanyId={progress.selectedCompanyId}
          onAdvanceNext={() => setManualStepId(null)}
        />
      </div>

      <section aria-labelledby="quick-setup-shortcuts-heading" className="space-y-3 pt-2">
        <h2 id="quick-setup-shortcuts-heading" className="text-balance text-sm font-semibold text-foreground">
          빠른 설정 바로가기
        </h2>
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {QUICK_SHORTCUTS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.id}
                to={item.to}
                className="group flex flex-col justify-between rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs transition-colors duration-150 hover:border-foreground/25 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex size-8 items-center justify-center rounded-lg bg-muted text-foreground">
                      <Icon aria-hidden="true" className="size-4" />
                    </span>
                    <ArrowRight aria-hidden="true" className="size-4 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground" />
                  </div>
                  <h3 className="mt-3 text-balance text-sm font-semibold text-foreground">{item.title}</h3>
                  <p className="mt-1 text-pretty text-xs text-muted-foreground">{item.description}</p>
                </div>
              </Link>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export default GetStarted;
