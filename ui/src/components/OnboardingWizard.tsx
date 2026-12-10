import {
  useEffect, useState, useRef, useCallback, useMemo,
  type ComponentType, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AdapterEnvironmentTestResult } from "@paperwork/shared";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { companiesApi } from "../api/companies";
import { agentsApi } from "../api/agents";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { Dialog, DialogPortal } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";
import { getUIAdapter } from "../adapters";
import { resolveRouteOnboardingOptions } from "../lib/onboarding-route";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { AsciiArtAnimation } from "./AsciiArtAnimation";
import {
  buildWizardCreateValues, getAdapterPreset, getDefaultModelForAdapter,
  isWizardLocalAdapter, resolveEffectiveAdapterCommand, withUnsetAnthropicApiKey,
  type WizardAdapterType, type WizardStep,
} from "./onboarding/wizard/adapterPresets";
import { DEFAULT_TASK_DESCRIPTION, DEFAULT_TASK_TITLE, STARTER_TASK_TEMPLATES } from "./onboarding/wizard/starterTemplates";
import { useWizardDraft } from "./onboarding/wizard/useWizardDraft";
import { WizardAgentStep } from "./onboarding/wizard/WizardAgentStep";
import { Building2, Bot, ListTodo, Rocket, ArrowLeft, ArrowRight, Sparkles, Check, Loader2, X } from "lucide-react";

type Step = WizardStep;
type AdapterType = WizardAdapterType;

const STEP_TABS = [
  { step: 1 as Step, label: "회사", icon: Building2 },
  { step: 2 as Step, label: "에이전트", icon: Bot },
  { step: 3 as Step, label: "작업", icon: ListTodo },
  { step: 4 as Step, label: "실행", icon: Rocket },
] as const;

const HANDOFF_DELAY_MS = 450;

export function OnboardingWizard() {
  const { onboardingOpen, onboardingOptions, closeOnboarding } = useDialog();
  const { companies, setSelectedCompanyId, loading: companiesLoading } = useCompany();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { companyPrefix } = useParams<{ companyPrefix?: string }>();
  const [routeDismissed, setRouteDismissed] = useState(false);

  const routeOnboardingOptions =
    companyPrefix && companiesLoading
      ? null
      : resolveRouteOnboardingOptions({ pathname: location.pathname, companyPrefix, companies });
  const effectiveOnboardingOpen =
    onboardingOpen || (routeOnboardingOptions !== null && !routeDismissed);
  const effectiveOnboardingOptions = onboardingOpen
    ? onboardingOptions
    : routeOnboardingOptions ?? {};

  const effectiveInitialStep: Step = effectiveOnboardingOptions.initialStep ?? 1;
  const existingCompanyId = effectiveOnboardingOptions.companyId;

  const [step, setStep] = useState<Step>(effectiveInitialStep);
  const [loading, setLoading] = useState(false);
  const [probingEnv, setProbingEnv] = useState(false);
  const [probeFailPending, setProbeFailPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nestedOverlayOpen, setNestedOverlayOpen] = useState(false);

  const [companyName, setCompanyName] = useState("");
  const [agentName, setAgentName] = useState("CEO");
  const [adapterType, setAdapterType] = useState<AdapterType>("claude_local");
  const [model, setModel] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [adapterEnvResult, setAdapterEnvResult] = useState<AdapterEnvironmentTestResult | null>(null);
  const [adapterEnvError, setAdapterEnvError] = useState<string | null>(null);
  const [adapterEnvLoading, setAdapterEnvLoading] = useState(false);
  const [forceUnsetAnthropicApiKey, setForceUnsetAnthropicApiKey] = useState(false);
  const [unsetAnthropicLoading, setUnsetAnthropicLoading] = useState(false);

  const [taskTitle, setTaskTitle] = useState(DEFAULT_TASK_TITLE);
  const [taskDescription, setTaskDescription] = useState(DEFAULT_TASK_DESCRIPTION);
  const [handoffTarget, setHandoffTarget] = useState<{ issueRef: string; url: string } | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Partial<Record<Step, HTMLButtonElement | null>>>({});
  const pendingTabFocusRef = useRef<Step | null>(null);
  const launchButtonRef = useRef<HTMLButtonElement>(null);
  const handoffTimerRef = useRef<number | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const autoResizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  const [createdCompanyId, setCreatedCompanyId] = useState<string | null>(existingCompanyId ?? null);
  const [createdCompanyPrefix, setCreatedCompanyPrefix] = useState<string | null>(null);
  const [createdAgentId, setCreatedAgentId] = useState<string | null>(null);
  const [createdIssueRef, setCreatedIssueRef] = useState<string | null>(null);

  const draftSnapshot = useMemo(
    () => ({
      companyId: createdCompanyId, companyPrefix: createdCompanyPrefix, companyName,
      agentName, adapterType, model, taskTitle, taskDescription, step,
    }),
    [createdCompanyId, createdCompanyPrefix, companyName, agentName, adapterType, model, taskTitle, taskDescription, step],
  );
  const { resumableDraft, dismissResumableDraft, clearDraft } = useWizardDraft({
    open: effectiveOnboardingOpen,
    existingCompanyId,
    snapshot: draftSnapshot,
  });

  useEffect(() => { setRouteDismissed(false); }, [location.pathname]);
  useEffect(() => () => {
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!effectiveOnboardingOpen) return;
    setStep(effectiveOnboardingOptions.initialStep ?? 1);
    setCreatedCompanyId(effectiveOnboardingOptions.companyId ?? null);
    setCreatedCompanyPrefix(null);
    setHandoffTarget(null);
    setNestedOverlayOpen(false);
  }, [effectiveOnboardingOpen, effectiveOnboardingOptions.companyId, effectiveOnboardingOptions.initialStep]);

  useEffect(() => {
    if (!effectiveOnboardingOpen || !createdCompanyId || createdCompanyPrefix) return;
    const company = companies.find((c) => c.id === createdCompanyId);
    if (company) setCreatedCompanyPrefix(company.issuePrefix);
  }, [effectiveOnboardingOpen, createdCompanyId, createdCompanyPrefix, companies]);

  useEffect(() => { if (step === 3) autoResizeTextarea(); }, [step, taskDescription, autoResizeTextarea]);
  useEffect(() => {
    setError(null);
    setNestedOverlayOpen(false);
    if (pendingTabFocusRef.current === step) {
      tabRefs.current[step]?.focus();
      pendingTabFocusRef.current = null;
    }
  }, [step]);

  const isLocalAdapter = isWizardLocalAdapter(adapterType);
  const adapterPreset = getAdapterPreset(adapterType);
  const effectiveAdapterCommand = resolveEffectiveAdapterCommand(adapterType, command);

  useEffect(() => {
    if (step !== 2) return;
    setAdapterEnvResult(null);
    setAdapterEnvError(null);
    setProbeFailPending(false);
  }, [step, adapterType, model, command, args]);

  const hasAnthropicApiKeyOverrideCheck =
    adapterEnvResult?.checks.some((c) => c.code === "claude_anthropic_api_key_overrides_subscription") ?? false;
  const shouldSuggestUnsetAnthropicApiKey =
    adapterType === "claude_local" && adapterEnvResult?.status === "fail" && hasAnthropicApiKeyOverrideCheck;

  const maxReachableStep: Step = createdCompanyId && createdAgentId ? 4 : createdCompanyId ? 2 : 1;
  const canJumpToStep = (target: Step): boolean => target >= effectiveInitialStep && target <= maxReachableStep;
  const getStepDisabledReason = (target: Step): string | undefined => {
    if (target < effectiveInitialStep) return "현재 워크스페이스의 회사가 이미 선택되어 있습니다.";
    if (target > maxReachableStep) return !createdCompanyId ? "먼저 1단계(회사)를 완료하세요." : "먼저 2단계(에이전트)를 완료하세요.";
    return undefined;
  };

  const resolvedCompanyName =
    companies.find((c) => c.id === createdCompanyId)?.name || companyName.trim() || createdCompanyPrefix || "워크스페이스";

  const launchBlockReason = !createdCompanyId
    ? "실행하기 전에 1단계에서 회사를 생성하거나 선택하세요."
    : !createdAgentId
      ? "실행하기 전에 2단계에서 에이전트를 생성하세요."
      : !taskTitle.trim()
        ? "실행하기 전에 3단계에서 작업 제목을 입력하세요."
        : null;

  useEffect(() => {
    if (effectiveOnboardingOpen && step === 4 && !launchBlockReason && !handoffTarget) {
      launchButtonRef.current?.focus();
    }
  }, [effectiveOnboardingOpen, step, launchBlockReason, handoffTarget]);

  const reset = useCallback((options?: { clearDraft?: boolean }) => {
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
    setStep(1);
    setLoading(false);
    setProbingEnv(false);
    setProbeFailPending(false);
    setError(null);
    setNestedOverlayOpen(false);
    setCompanyName("");
    setAgentName("CEO");
    setAdapterType("claude_local");
    setModel("");
    setCommand("");
    setArgs("");
    setAdapterEnvResult(null);
    setAdapterEnvError(null);
    setAdapterEnvLoading(false);
    setForceUnsetAnthropicApiKey(false);
    setUnsetAnthropicLoading(false);
    setTaskTitle(DEFAULT_TASK_TITLE);
    setTaskDescription(DEFAULT_TASK_DESCRIPTION);
    setCreatedCompanyId(null);
    setCreatedCompanyPrefix(null);
    setCreatedAgentId(null);
    setCreatedIssueRef(null);
    setHandoffTarget(null);
    if (options?.clearDraft) clearDraft();
  }, [clearDraft]);

  const handleClose = useCallback(() => {
    setRouteDismissed(true);
    reset();
    closeOnboarding();
  }, [reset, closeOnboarding]);

  const handleEscapeClose = useCallback(() => {
    if (nestedOverlayOpen) return;
    handleClose();
  }, [nestedOverlayOpen, handleClose]);

  useFocusTrap({ open: effectiveOnboardingOpen, containerRef: dialogRef, onClose: handleEscapeClose });

  function handleResumeDraft() {
    if (!resumableDraft) return;
    const restoredCompanyId = existingCompanyId ?? resumableDraft.companyId;
    const restoredMaxStep: Step = restoredCompanyId && createdAgentId ? 4 : restoredCompanyId ? 2 : 1;
    const restoredStep = Math.max(effectiveInitialStep, Math.min(resumableDraft.step, restoredMaxStep)) as Step;
    setCreatedCompanyId(restoredCompanyId);
    setCreatedCompanyPrefix(resumableDraft.companyPrefix);
    setCompanyName(resumableDraft.companyName);
    setAgentName(resumableDraft.agentName);
    setAdapterType(resumableDraft.adapterType);
    setModel(resumableDraft.model);
    setTaskTitle(resumableDraft.taskTitle);
    setTaskDescription(resumableDraft.taskDescription);
    setStep(restoredStep);
    setError(null);
    dismissResumableDraft();
  }

  function handleStartFresh() {
    reset({ clearDraft: true });
    setStep(effectiveInitialStep);
    setCreatedCompanyId(existingCompanyId ?? null);
  }

  function selectAdapterType(nextType: AdapterType) {
    setAdapterType(nextType);
    setModel(getDefaultModelForAdapter(nextType));
    setError(null);
  }

  function buildAdapterConfig(): Record<string, unknown> {
    const adapter = getUIAdapter(adapterType);
    const config = adapter.buildAdapterConfig(buildWizardCreateValues({ adapterType, model, command, args }));
    return adapterType === "claude_local" && forceUnsetAnthropicApiKey ? withUnsetAnthropicApiKey(config) : config;
  }

  async function runAdapterEnvironmentTest(adapterConfigOverride?: Record<string, unknown>): Promise<AdapterEnvironmentTestResult | null> {
    if (!createdCompanyId) {
      setAdapterEnvError("어댑터 환경을 점검하려면 먼저 회사를 생성하거나 선택하세요.");
      return null;
    }
    setAdapterEnvLoading(true);
    setAdapterEnvError(null);
    try {
      const result = await agentsApi.testEnvironment(createdCompanyId, adapterType, {
        adapterConfig: adapterConfigOverride ?? buildAdapterConfig(),
      });
      setAdapterEnvResult(result);
      setProbeFailPending(result.status === "fail");
      return result;
    } catch (err) {
      setAdapterEnvError(err instanceof Error ? err.message : "어댑터 환경 점검에 실패했습니다.");
      return null;
    } finally {
      setAdapterEnvLoading(false);
    }
  }

  async function handleStep1Next() {
    const trimmedName = companyName.trim();
    if (createdCompanyId) {
      if (!trimmedName && !resolvedCompanyName) return;
      setError(null);
      setStep(2);
      return;
    }
    if (!trimmedName) return;
    setLoading(true);
    setError(null);
    try {
      const company = await companiesApi.create({ name: trimmedName });
      setCreatedCompanyId(company.id);
      setCreatedCompanyPrefix(company.issuePrefix);
      setSelectedCompanyId(company.id);
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "회사를 생성하지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }

  async function handleStep2Next(options?: { bypassProbeFail?: boolean }) {
    if (!createdCompanyId) return;
    setError(null);
    if (isLocalAdapter && !options?.bypassProbeFail) {
      if (!adapterEnvResult) {
        setProbingEnv(true);
        const result = await runAdapterEnvironmentTest();
        setProbingEnv(false);
        if (!result || result.status === "fail") return;
      } else if (adapterEnvResult.status === "fail") {
        setProbeFailPending(true);
        return;
      }
    }
    setProbeFailPending(false);
    setLoading(true);
    try {
      const agent = await agentsApi.create(createdCompanyId, {
        name: agentName.trim(),
        role: "ceo",
        adapterType,
        adapterConfig: buildAdapterConfig(),
        runtimeConfig: {
          heartbeat: { enabled: true, intervalSec: 3600, wakeOnDemand: true, cooldownSec: 10, maxConcurrentRuns: 1 },
        },
      });
      setCreatedAgentId(agent.id);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "에이전트를 생성하지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }

  async function handleUnsetAnthropicApiKey() {
    if (!createdCompanyId || unsetAnthropicLoading) return;
    setUnsetAnthropicLoading(true);
    setError(null);
    setAdapterEnvError(null);
    setForceUnsetAnthropicApiKey(true);
    const configWithUnset = withUnsetAnthropicApiKey(buildAdapterConfig());
    try {
      if (createdAgentId) {
        await agentsApi.update(createdAgentId, { adapterConfig: configWithUnset }, createdCompanyId);
        queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
      }
      const result = await runAdapterEnvironmentTest(configWithUnset);
      if (result?.status === "fail") {
        setError("ANTHROPIC_API_KEY를 해제하고 재시도했지만 환경 점검이 여전히 실패했습니다.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "ANTHROPIC_API_KEY 해제 및 재시도에 실패했습니다.");
    } finally {
      setUnsetAnthropicLoading(false);
    }
  }

  function handleStep3Next() {
    if (!createdCompanyId || !createdAgentId) return;
    setError(null);
    setStep(4);
  }

  function completeHandoffNavigation(targetUrl: string) {
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
    reset({ clearDraft: true });
    closeOnboarding();
    navigate(targetUrl);
  }

  async function handleLaunch() {
    if (!createdCompanyId || !createdAgentId || !taskTitle.trim() || handoffTarget) return;
    setLoading(true);
    setError(null);
    try {
      let issueRef = createdIssueRef;
      if (!issueRef) {
        const issue = await issuesApi.create(createdCompanyId, {
          title: taskTitle.trim(),
          ...(taskDescription.trim() ? { description: taskDescription.trim() } : {}),
          assigneeAgentId: createdAgentId,
          status: "todo",
        });
        issueRef = issue.identifier ?? issue.id;
        setCreatedIssueRef(issueRef);
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(createdCompanyId) });
      }
      setSelectedCompanyId(createdCompanyId);
      clearDraft();
      const targetUrl = createdCompanyPrefix ? `/${createdCompanyPrefix}/issues/${issueRef}` : `/issues/${issueRef}`;
      setHandoffTarget({ issueRef, url: targetUrl });
      handoffTimerRef.current = window.setTimeout(() => completeHandoffNavigation(targetUrl), HANDOFF_DELAY_MS);
    } catch (err) {
      setError(err instanceof Error ? err.message : "작업을 생성하지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }

  function handleTabKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>, currentStep: Step) {
    const reachableSteps = STEP_TABS.map((tab) => tab.step).filter((s) => canJumpToStep(s));
    if (reachableSteps.length === 0) return;
    const currentIndex = Math.max(0, reachableSteps.indexOf(currentStep));
    const nextStep =
      e.key === "ArrowRight" ? reachableSteps[(currentIndex + 1) % reachableSteps.length]!
        : e.key === "ArrowLeft" ? reachableSteps[(currentIndex - 1 + reachableSteps.length) % reachableSteps.length]!
          : e.key === "Home" ? reachableSteps[0]!
            : e.key === "End" ? reachableSteps[reachableSteps.length - 1]!
              : null;
    if (nextStep === null) return;
    e.preventDefault();
    pendingTabFocusRef.current = nextStep;
    setStep(nextStep);
    tabRefs.current[nextStep]?.focus();
  }

  function handleKeyDown(e: ReactKeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (step === 1 && (createdCompanyId || companyName.trim())) void handleStep1Next();
      else if (step === 2 && agentName.trim() && !probingEnv && !adapterEnvLoading) void handleStep2Next();
      else if (step === 3 && taskTitle.trim()) handleStep3Next();
      else if (step === 4 && !launchBlockReason && !handoffTarget) void handleLaunch();
    }
  }

  if (!effectiveOnboardingOpen) return null;

  const showProbeFailGate = probeFailPending || adapterEnvResult?.status === "fail";
  const footerAction =
    step === 1
      ? { label: loading ? "생성 중..." : "다음", disabled: (!createdCompanyId && !companyName.trim()) || loading, busy: loading, onClick: () => void handleStep1Next() }
      : step === 2
        ? { label: probingEnv ? "환경 점검 중..." : loading ? "에이전트 생성 중..." : "다음", disabled: !agentName.trim() || loading || probingEnv || adapterEnvLoading, busy: loading || probingEnv, onClick: () => void handleStep2Next() }
        : step === 3
          ? { label: loading ? "생성 중..." : "다음", disabled: !taskTitle.trim() || loading, busy: loading, onClick: handleStep3Next }
          : { label: handoffTarget ? "이동 중..." : loading ? "생성 중..." : "작업 생성 및 시작", disabled: loading || Boolean(launchBlockReason) || Boolean(handoffTarget), busy: loading || Boolean(handoffTarget), title: launchBlockReason ?? undefined, onClick: () => void handleLaunch() };

  return (
    <Dialog open={effectiveOnboardingOpen} onOpenChange={(open) => { if (!open) handleClose(); }}>
      <DialogPortal>
        <div className="fixed inset-0 z-50 bg-background" />
        <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="onboarding-wizard-title" className="fixed inset-0 z-50 flex" onKeyDown={handleKeyDown}>
          <button
            type="button"
            aria-label="온보딩 닫기"
            onClick={handleClose}
            className="absolute left-3 top-3 z-10 rounded-sm p-1.5 text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:left-4 sm:top-4"
          >
            <X className="h-5 w-5" aria-hidden="true" />
            <span className="sr-only">닫기</span>
          </button>

          <div className={cn("flex w-full flex-col overflow-y-auto transition-[width] duration-500 ease-in-out", step === 1 ? "md:w-1/2" : "md:w-full")}>
            <div className="mx-auto mb-6 mt-12 w-full max-w-md shrink-0 rounded-md border border-border/80 bg-card/95 px-4 py-6 backdrop-blur-md sm:mb-10 sm:mt-16 sm:px-8 sm:py-10">
              <div className="mb-3 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                  <span className="font-medium text-foreground">{step} / 4 단계 · 약 2분</span>
                  <span>{Math.round((step / 4) * 100)}%</span>
                </div>
                <div className="h-1 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div className="h-full rounded-full bg-[var(--pw-token-accent)] transition-[width] duration-300" style={{ width: `${(step / 4) * 100}%` }} />
                </div>
              </div>

              <div role="tablist" aria-label="온보딩 단계" className="mb-6 flex flex-nowrap items-center gap-0 overflow-x-auto border-b border-border/80">
                {STEP_TABS.map(({ step: s, label, icon: Icon }) => {
                  const reachable = canJumpToStep(s);
                  return (
                    <button
                      key={s}
                      ref={(el) => { tabRefs.current[s] = el; }}
                      id={`onboarding-step-tab-${s}`}
                      type="button"
                      role="tab"
                      aria-selected={s === step}
                      aria-disabled={!reachable}
                      aria-current={s === step ? "step" : undefined}
                      aria-label={`${s}단계: ${label}`}
                      tabIndex={s === step ? 0 : -1}
                      disabled={!reachable}
                      title={getStepDisabledReason(s)}
                      onKeyDown={(e) => handleTabKeyDown(e, s)}
                      onClick={() => { if (reachable) setStep(s); }}
                      className={cn(
                        "-mb-px flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-2.5 py-2 text-[11px] font-semibold tracking-wide tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-3",
                        s === step ? "cursor-pointer border-foreground text-foreground" : reachable ? "cursor-pointer border-transparent text-muted-foreground hover:border-border hover:text-foreground/80" : "cursor-not-allowed border-transparent text-muted-foreground/45",
                      )}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="inline-flex items-center gap-1">
                        <span className="font-mono text-[10px] opacity-70 tabular-nums">0{s}</span>
                        {label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {resumableDraft && (
                <div role="region" aria-label="저장된 온보딩 설정" className="mb-5 space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs">
                  <p className="font-medium text-foreground">
                    저장된 온보딩 설정이 있습니다{resumableDraft.companyName.trim() ? ` (${resumableDraft.companyName.trim()})` : ""}.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" className="h-7 px-2.5 text-xs" onClick={handleResumeDraft}>이전 설정 이어서 하기</Button>
                    <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={handleStartFresh}>새로 시작</Button>
                  </div>
                </div>
              )}

              <div role="tabpanel" aria-labelledby={`onboarding-step-tab-${step}`}>
                {step === 1 && (
                  <div className="space-y-5">
                    <StepHeader icon={Building2} title="회사 이름 설정" description="에이전트가 소속되어 일할 워크스페이스 이름을 입력하세요." />
                    <div className="group mt-3">
                      <label htmlFor="onboarding-company-name" className={cn("mb-1 block text-xs transition-colors", companyName.trim() ? "text-foreground" : "text-muted-foreground group-focus-within:text-foreground")}>
                        회사 이름
                      </label>
                      <input
                        id="onboarding-company-name"
                        readOnly={Boolean(createdCompanyId)}
                        className={cn(
                          "w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50",
                          createdCompanyId && "cursor-not-allowed bg-muted/40 text-muted-foreground",
                        )}
                        placeholder="예: 에크미 랩스"
                        value={createdCompanyId ? (companyName || resolvedCompanyName) : companyName}
                        onChange={(e) => { if (createdCompanyId) return; setCompanyName(e.target.value); setError(null); }}
                        autoFocus={!createdCompanyId}
                      />
                      {createdCompanyId && (
                        <p role="status" aria-live="polite" className="mt-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          이미 생성된 회사({resolvedCompanyName})가 선택되어 있습니다. 다음을 누르면 중복 생성 없이 에이전트 단계로 이동합니다.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {step === 2 && (
                  <div className="space-y-5">
                    <StepHeader icon={Bot} title="첫 에이전트 만들기" description="이 에이전트가 작업을 실행할 방식과 어댑터를 선택하세요." />
                    <WizardAgentStep
                      createdCompanyId={createdCompanyId}
                      agentName={agentName}
                      onAgentNameChange={(value) => { setAgentName(value); setError(null); }}
                      adapterType={adapterType}
                      onSelectAdapterType={selectAdapterType}
                      isLocalAdapter={isLocalAdapter}
                      adapterPreset={adapterPreset}
                      effectiveAdapterCommand={effectiveAdapterCommand}
                      model={model}
                      onSelectModel={(id) => { setModel(id); setError(null); }}
                      adapterEnvResult={adapterEnvResult}
                      adapterEnvError={adapterEnvError}
                      adapterEnvLoading={adapterEnvLoading}
                      probingEnv={probingEnv}
                      loading={loading}
                      showProbeFailGate={showProbeFailGate}
                      shouldSuggestUnsetAnthropicApiKey={shouldSuggestUnsetAnthropicApiKey}
                      unsetAnthropicLoading={unsetAnthropicLoading}
                      onRunAdapterEnvTest={() => void runAdapterEnvironmentTest()}
                      onRetryProbe={() => { setProbeFailPending(false); void runAdapterEnvironmentTest(); }}
                      onProceedAnyway={() => void handleStep2Next({ bypassProbeFail: true })}
                      onUnsetAnthropicApiKey={() => void handleUnsetAnthropicApiKey()}
                      onOverlayOpenChange={setNestedOverlayOpen}
                    />
                  </div>
                )}

                {step === 3 && (
                  <div className="space-y-5">
                    <StepHeader icon={ListTodo} title="첫 작업 지정" description="에이전트가 바로 착수할 수 있는 작은 작업을 입력하세요. 버그 수정, 리서치, 스크립트 작성 무엇이든 좋습니다." />
                    <div>
                      <p className="mb-1.5 text-xs text-muted-foreground">빠른 시작 템플릿</p>
                      <div className="flex flex-wrap gap-1.5">
                        {STARTER_TASK_TEMPLATES.map((tpl) => {
                          const selected = taskTitle === tpl.title && taskDescription === tpl.description;
                          return (
                            <button
                              key={tpl.id}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => { setTaskTitle(tpl.title); setTaskDescription(tpl.description); setError(null); }}
                              className={cn("rounded-md border px-2.5 py-1 text-xs transition-colors", selected ? "border-foreground bg-accent font-medium text-foreground" : "border-border bg-card text-muted-foreground hover:bg-accent/50 hover:text-foreground")}
                            >
                              {tpl.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div>
                      <label htmlFor="onboarding-task-title" className="mb-1 block text-xs text-muted-foreground">작업 제목</label>
                      <input id="onboarding-task-title" className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50" placeholder="예: 경쟁사 가격 정책 조사" value={taskTitle} onChange={(e) => { setTaskTitle(e.target.value); setError(null); }} autoFocus />
                    </div>
                    <div>
                      <label htmlFor="onboarding-task-description" className="mb-1 block text-xs text-muted-foreground">상세 설명 (선택)</label>
                      <textarea id="onboarding-task-description" ref={textareaRef} className="min-h-[120px] max-h-[300px] w-full resize-none overflow-y-auto rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50" placeholder="에이전트가 수행해야 할 작업 내용을 자세히 적어주세요..." value={taskDescription} onChange={(e) => { setTaskDescription(e.target.value); setError(null); }} />
                    </div>
                  </div>
                )}

                {step === 4 && (
                  <div className="space-y-5">
                    <StepHeader icon={Rocket} title="실행 준비 완료" description="모든 설정이 완료되었습니다. 실행하면 첫 작업을 생성하고 에이전트를 깨운 뒤 작업 화면으로 이동합니다." />
                    {launchBlockReason && (
                      <div role="status" aria-live="polite" className="rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-3 py-2 text-xs text-[var(--pw-token-warning-text)]">
                        {launchBlockReason}
                      </div>
                    )}
                    {handoffTarget && (
                      <div role="status" aria-live="polite" className="space-y-2 rounded-md border border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] px-3 py-2.5 text-xs text-[var(--pw-token-success-text)]">
                        <div className="flex items-center gap-2 font-medium">
                          <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>첫 작업이 준비되었습니다 ({handoffTarget.issueRef})</span>
                        </div>
                        <p className="text-[11px] opacity-90">에이전트가 작업을 시작했습니다. 곧 작업 화면으로 이동합니다.</p>
                        <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => completeHandoffNavigation(handoffTarget.url)}>
                          작업 화면으로 바로 이동
                        </Button>
                      </div>
                    )}
                    <div className="divide-y divide-border rounded-md border border-border">
                      {[
                        { icon: Building2, primary: resolvedCompanyName, secondary: "회사" },
                        { icon: Bot, primary: agentName, secondary: getUIAdapter(adapterType).label },
                        { icon: ListTodo, primary: taskTitle, secondary: "첫 작업" },
                      ].map(({ icon: Icon, primary, secondary }) => (
                        <div key={secondary} className="flex items-center gap-3 px-3 py-2.5">
                          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{primary}</p>
                            <p className="text-xs text-muted-foreground">{secondary}</p>
                          </div>
                          <Check className="h-4 w-4 shrink-0 text-[var(--pw-token-success)]" aria-hidden="true" />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {error && <div className="mt-3"><p className="text-xs text-destructive" role="alert">{error}</p></div>}

              <div className="mt-8 flex items-center justify-between gap-2">
                <div>
                  {step > effectiveInitialStep && !handoffTarget && (
                    <Button variant="ghost" size="sm" onClick={() => setStep(Math.max(effectiveInitialStep, step - 1) as Step)} disabled={loading || probingEnv}>
                      <ArrowLeft className="mr-1 h-3.5 w-3.5" aria-hidden="true" />이전
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button key={step === 4 ? "launch-cta" : "step-cta"} ref={step === 4 ? launchButtonRef : undefined} autoFocus={step === 4} size="sm" disabled={footerAction.disabled} title={footerAction.title} onClick={footerAction.onClick}>
                    {footerAction.busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <ArrowRight className="mr-1 h-3.5 w-3.5" aria-hidden="true" />}
                    {footerAction.label}
                  </Button>
                </div>
              </div>
              <p className="mt-2.5 text-right text-[11px] text-muted-foreground">
                <kbd className="rounded border border-border bg-muted/60 px-1 py-0.5 font-mono text-[10px]">⌘/Ctrl + Enter</kbd>로 다음 단계
              </p>
            </div>
          </div>

          <div className={cn("hidden overflow-hidden bg-[var(--pw-token-shell-frame-bg)] transition-[width,opacity] duration-500 ease-in-out md:block", step === 1 ? "w-1/2 opacity-100" : "w-0 opacity-0")}>
            <AsciiArtAnimation />
          </div>
        </div>
      </DialogPortal>
    </Dialog>
  );
}

function StepHeader({ icon: Icon, title, description }: { icon: ComponentType<{ className?: string }>; title: string; description: string }) {
  return (
    <div className="mb-1 flex items-center gap-3">
      <div className="rounded-md bg-muted/50 p-2"><Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" /></div>
      <div>
        <h2 id="onboarding-wizard-title" className="text-base font-medium text-foreground">{title}</h2>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}
