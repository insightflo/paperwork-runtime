import { useEffect, useState, useRef, useCallback, useMemo, type ComponentType } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdapterEnvironmentTestResult } from "@paperwork/shared";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { companiesApi } from "../api/companies";
import { agentsApi } from "../api/agents";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { Dialog, DialogPortal } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { cn } from "../lib/utils";
import { extractProviderIdWithFallback } from "../lib/model-utils";
import { getUIAdapter } from "../adapters";
import { resolveRouteOnboardingOptions } from "../lib/onboarding-route";
import { AsciiArtAnimation } from "./AsciiArtAnimation";
import {
  buildWizardCreateValues,
  getAdapterPreset,
  getDefaultModelForAdapter,
  isWizardLocalAdapter,
  resolveEffectiveAdapterCommand,
  withUnsetAnthropicApiKey,
  type WizardAdapterType,
  type WizardStep,
} from "./onboarding/wizard/adapterPresets";
import {
  DEFAULT_TASK_DESCRIPTION,
  DEFAULT_TASK_TITLE,
  STARTER_TASK_TEMPLATES,
} from "./onboarding/wizard/starterTemplates";
import { useWizardDraft } from "./onboarding/wizard/useWizardDraft";
import {
  Building2, Bot, Code, ListTodo, Rocket,
  ArrowLeft, ArrowRight, Sparkles, Check, Loader2, ChevronDown, X,
} from "lucide-react";

type Step = WizardStep;
type AdapterType = WizardAdapterType;

interface AdapterCardOption {
  value: AdapterType;
  label: string;
  icon: ComponentType<{ className?: string }>;
  desc: string;
  recommended?: boolean;
}

const STEP_TABS = [
  { step: 1 as Step, label: "Company", icon: Building2 },
  { step: 2 as Step, label: "Agent", icon: Bot },
  { step: 3 as Step, label: "Work", icon: ListTodo },
  { step: 4 as Step, label: "Launch", icon: Rocket },
] as const;

const PRIMARY_ADAPTER_OPTIONS: readonly AdapterCardOption[] = [
  { value: "claude_local" as const, label: "Claude Code", icon: Sparkles, desc: "Local Claude agent", recommended: true },
  { value: "codex_local" as const, label: "Codex", icon: Code, desc: "Local Codex agent", recommended: true },
];

const MORE_ADAPTER_OPTIONS: readonly AdapterCardOption[] = [
  { value: "pi_local" as const, label: "Pi", icon: Bot, desc: "Local Pi agent" },
  { value: "devin_local" as const, label: "Devin (local)", icon: Bot, desc: "SWE-2 Flash / 2.1 local CLI" },
  { value: "commandcode_local" as const, label: "Command Code", icon: Code, desc: "Local Command Code agent" },
];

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
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");

  const [companyName, setCompanyName] = useState("");
  const [agentName, setAgentName] = useState("CEO");
  const [adapterType, setAdapterType] = useState<AdapterType>("claude_local");
  const [model, setModel] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [adapterEnvResult, setAdapterEnvResult] =
    useState<AdapterEnvironmentTestResult | null>(null);
  const [adapterEnvError, setAdapterEnvError] = useState<string | null>(null);
  const [adapterEnvLoading, setAdapterEnvLoading] = useState(false);
  const [forceUnsetAnthropicApiKey, setForceUnsetAnthropicApiKey] = useState(false);
  const [unsetAnthropicLoading, setUnsetAnthropicLoading] = useState(false);
  const [showMoreAdapters, setShowMoreAdapters] = useState(false);

  const [taskTitle, setTaskTitle] = useState(DEFAULT_TASK_TITLE);
  const [taskDescription, setTaskDescription] = useState(DEFAULT_TASK_DESCRIPTION);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const autoResizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  const [createdCompanyId, setCreatedCompanyId] = useState<string | null>(
    existingCompanyId ?? null,
  );
  const [createdCompanyPrefix, setCreatedCompanyPrefix] = useState<string | null>(null);
  const [createdAgentId, setCreatedAgentId] = useState<string | null>(null);
  const [createdIssueRef, setCreatedIssueRef] = useState<string | null>(null);

  const draftSnapshot = useMemo(
    () => ({
      companyId: createdCompanyId,
      companyPrefix: createdCompanyPrefix,
      companyName,
      agentName,
      adapterType,
      model,
      taskTitle,
      taskDescription,
      step,
    }),
    [createdCompanyId, createdCompanyPrefix, companyName, agentName, adapterType, model, taskTitle, taskDescription, step],
  );
  const { resumableDraft, dismissResumableDraft, clearDraft } = useWizardDraft({
    open: effectiveOnboardingOpen,
    existingCompanyId,
    snapshot: draftSnapshot,
  });

  useEffect(() => {
    setRouteDismissed(false);
  }, [location.pathname]);

  // Sync step and company when onboarding opens with options (independent of company-list refreshes).
  useEffect(() => {
    if (!effectiveOnboardingOpen) return;
    setStep(effectiveOnboardingOptions.initialStep ?? 1);
    setCreatedCompanyId(effectiveOnboardingOptions.companyId ?? null);
    setCreatedCompanyPrefix(null);
  }, [
    effectiveOnboardingOpen,
    effectiveOnboardingOptions.companyId,
    effectiveOnboardingOptions.initialStep,
  ]);

  useEffect(() => {
    if (!effectiveOnboardingOpen || !createdCompanyId || createdCompanyPrefix) return;
    const company = companies.find((c) => c.id === createdCompanyId);
    if (company) setCreatedCompanyPrefix(company.issuePrefix);
  }, [effectiveOnboardingOpen, createdCompanyId, createdCompanyPrefix, companies]);

  useEffect(() => {
    if (step === 3) autoResizeTextarea();
  }, [step, taskDescription, autoResizeTextarea]);

  useEffect(() => {
    setError(null);
  }, [step]);

  const { data: adapterModels } = useQuery({
    queryKey: createdCompanyId
      ? queryKeys.agents.adapterModels(createdCompanyId, adapterType)
      : ["agents", "none", "adapter-models", adapterType],
    queryFn: () => agentsApi.adapterModels(createdCompanyId!, adapterType),
    enabled: Boolean(createdCompanyId) && effectiveOnboardingOpen && step === 2,
  });

  const isLocalAdapter = isWizardLocalAdapter(adapterType);
  const adapterPreset = getAdapterPreset(adapterType);
  const effectiveAdapterCommand = resolveEffectiveAdapterCommand(adapterType, command);

  useEffect(() => {
    if (step !== 2) return;
    setAdapterEnvResult(null);
    setAdapterEnvError(null);
    setProbeFailPending(false);
  }, [step, adapterType, model, command, args]);

  const selectedModel = (adapterModels ?? []).find((m) => m.id === model);
  const hasAnthropicApiKeyOverrideCheck =
    adapterEnvResult?.checks.some(
      (check) => check.code === "claude_anthropic_api_key_overrides_subscription",
    ) ?? false;
  const shouldSuggestUnsetAnthropicApiKey =
    adapterType === "claude_local" &&
    adapterEnvResult?.status === "fail" &&
    hasAnthropicApiKeyOverrideCheck;
  const filteredModels = useMemo(() => {
    const query = modelSearch.trim().toLowerCase();
    return (adapterModels ?? []).filter((entry) => {
      if (!query) return true;
      const provider = extractProviderIdWithFallback(entry.id, "");
      return (
        entry.id.toLowerCase().includes(query) ||
        entry.label.toLowerCase().includes(query) ||
        provider.toLowerCase().includes(query)
      );
    });
  }, [adapterModels, modelSearch]);
  const sortedModels = [...filteredModels].sort((a, b) => a.id.localeCompare(b.id));

  const maxReachableStep: Step =
    createdCompanyId && createdAgentId ? 4 : createdCompanyId ? 2 : 1;
  const canJumpToStep = (target: Step): boolean =>
    target >= effectiveInitialStep && target <= maxReachableStep;
  const getStepDisabledReason = (target: Step): string | undefined => {
    if (target < effectiveInitialStep) return "Company is already selected for this workspace.";
    if (target > maxReachableStep) {
      return !createdCompanyId
        ? "Complete Step 1 (Company) first."
        : "Complete Step 2 (Agent) first.";
    }
    return undefined;
  };

  const resolvedCompanyName =
    companies.find((c) => c.id === createdCompanyId)?.name ||
    companyName.trim() ||
    createdCompanyPrefix ||
    "Workspace";

  const launchBlockReason = !createdCompanyId
    ? "Create or select a company in Step 1 before launching."
    : !createdAgentId
      ? "Create an agent in Step 2 before launching."
      : !taskTitle.trim()
        ? "Enter a work item title in Step 3 before launching."
        : null;

  function reset(options?: { clearDraft?: boolean }) {
    setStep(1);
    setLoading(false);
    setProbingEnv(false);
    setProbeFailPending(false);
    setError(null);
    setModelOpen(false);
    setModelSearch("");
    setShowMoreAdapters(false);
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
    if (options?.clearDraft) clearDraft();
  }

  function handleClose() {
    reset();
    closeOnboarding();
  }

  function handleResumeDraft() {
    if (!resumableDraft) return;
    const restoredCompanyId = existingCompanyId ?? resumableDraft.companyId;
    const restoredMaxStep: Step =
      restoredCompanyId && createdAgentId ? 4 : restoredCompanyId ? 2 : 1;
    const restoredStep = Math.max(
      effectiveInitialStep,
      Math.min(resumableDraft.step, restoredMaxStep),
    ) as Step;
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
    const config = adapter.buildAdapterConfig(
      buildWizardCreateValues({ adapterType, model, command, args }),
    );
    return adapterType === "claude_local" && forceUnsetAnthropicApiKey
      ? withUnsetAnthropicApiKey(config)
      : config;
  }

  async function runAdapterEnvironmentTest(
    adapterConfigOverride?: Record<string, unknown>,
  ): Promise<AdapterEnvironmentTestResult | null> {
    if (!createdCompanyId) {
      setAdapterEnvError("Create or select a company before testing adapter environment.");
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
      setAdapterEnvError(err instanceof Error ? err.message : "Adapter environment test failed");
      return null;
    } finally {
      setAdapterEnvLoading(false);
    }
  }

  async function handleStep1Next() {
    setLoading(true);
    setError(null);
    try {
      const company = await companiesApi.create({ name: companyName.trim() });
      setCreatedCompanyId(company.id);
      setCreatedCompanyPrefix(company.issuePrefix);
      setSelectedCompanyId(company.id);
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      setStep(2);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create company");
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
          heartbeat: {
            enabled: true,
            intervalSec: 3600,
            wakeOnDemand: true,
            cooldownSec: 10,
            maxConcurrentRuns: 1,
          },
        },
      });
      setCreatedAgentId(agent.id);
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(createdCompanyId) });
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create agent");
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
        setError(
          "Retried with ANTHROPIC_API_KEY unset in adapter config, but the environment test is still failing.",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to unset ANTHROPIC_API_KEY and retry.");
    } finally {
      setUnsetAnthropicLoading(false);
    }
  }

  function handleStep3Next() {
    if (!createdCompanyId || !createdAgentId) return;
    setError(null);
    setStep(4);
  }

  async function handleLaunch() {
    if (!createdCompanyId || !createdAgentId || !taskTitle.trim()) return;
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
      reset({ clearDraft: true });
      closeOnboarding();
      navigate(createdCompanyPrefix ? `/${createdCompanyPrefix}/issues/${issueRef}` : `/issues/${issueRef}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create work item");
    } finally {
      setLoading(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if (step === 1 && companyName.trim()) void handleStep1Next();
      else if (step === 2 && agentName.trim() && !probingEnv && !adapterEnvLoading)
        void handleStep2Next();
      else if (step === 3 && taskTitle.trim()) handleStep3Next();
      else if (step === 4 && !launchBlockReason) void handleLaunch();
    }
  }

  if (!effectiveOnboardingOpen) return null;

  const showProbeFailGate = probeFailPending || adapterEnvResult?.status === "fail";
  const footerAction =
    step === 1
      ? { label: loading ? "Creating..." : "Next", disabled: !companyName.trim() || loading, busy: loading, onClick: () => void handleStep1Next() }
      : step === 2
        ? {
            label: probingEnv ? "Testing environment..." : loading ? "Creating agent..." : "Next",
            disabled: !agentName.trim() || loading || probingEnv || adapterEnvLoading,
            busy: loading || probingEnv,
            onClick: () => void handleStep2Next(),
          }
        : step === 3
          ? { label: loading ? "Creating..." : "Next", disabled: !taskTitle.trim() || loading, busy: loading, onClick: handleStep3Next }
          : {
              label: loading ? "Creating..." : "Create & Open Work Item",
              disabled: loading || Boolean(launchBlockReason),
              busy: loading,
              title: launchBlockReason ?? undefined,
              onClick: () => void handleLaunch(),
            };

  const renderAdapterCard = (opt: AdapterCardOption) => (
    <button
      key={opt.value}
      type="button"
      aria-pressed={adapterType === opt.value}
      className={cn(
        "flex flex-col items-center gap-1.5 rounded-md border p-3 text-xs transition-colors relative",
        adapterType === opt.value ? "border-foreground bg-accent" : "border-border hover:bg-accent/50",
      )}
      onClick={() => selectAdapterType(opt.value)}
    >
      {opt.recommended && (
        <span className="absolute -top-1.5 right-1.5 bg-green-500 text-white text-[9px] font-semibold px-1.5 py-0.5 rounded-full leading-none">
          Recommended
        </span>
      )}
      <opt.icon className="h-4 w-4" />
      <span className="font-medium">{opt.label}</span>
      <span className="text-muted-foreground text-[10px]">{opt.desc}</span>
    </button>
  );

  return (
    <Dialog
      open={effectiveOnboardingOpen}
      onOpenChange={(open) => {
        if (!open) {
          setRouteDismissed(true);
          handleClose();
        }
      }}
    >
      <DialogPortal>
        {/* Plain div instead of DialogOverlay — preserves background without scroll-locking. */}
        <div className="fixed inset-0 z-50 bg-background" />
        <div className="fixed inset-0 z-50 flex" onKeyDown={handleKeyDown}>
          <button
            type="button"
            aria-label="Close onboarding"
            onClick={handleClose}
            className="absolute top-4 left-4 z-10 rounded-sm p-1.5 text-muted-foreground/60 hover:text-foreground transition-colors"
          >
            <X className="h-5 w-5" />
            <span className="sr-only">Close</span>
          </button>

          <div
            className={cn(
              "w-full flex flex-col overflow-y-auto transition-[width] duration-500 ease-in-out",
              step === 1 ? "md:w-1/2" : "md:w-full",
            )}
          >
            <div className="w-full max-w-md mx-auto my-auto px-8 py-12 shrink-0 rounded-md border border-border/80 bg-card/95 backdrop-blur-md">
              {/* Progress tabs */}
              <div className="flex items-center gap-0 mb-6 border-b border-border/80">
                {STEP_TABS.map(({ step: s, label, icon: Icon }) => {
                  const reachable = canJumpToStep(s);
                  const disabledReason = getStepDisabledReason(s);
                  return (
                    <button
                      key={s}
                      type="button"
                      disabled={!reachable}
                      title={disabledReason}
                      aria-label={`Go to step ${s}: ${label}`}
                      aria-current={s === step ? "step" : undefined}
                      onClick={() => { if (reachable) setStep(s); }}
                      className={cn(
                        "flex items-center gap-1.5 px-3 py-2 text-[11px] font-semibold uppercase tracking-wider tabular-nums border-b-2 -mb-px transition-colors",
                        s === step
                          ? "border-foreground text-foreground cursor-pointer"
                          : reachable
                            ? "border-transparent text-muted-foreground hover:text-foreground/70 hover:border-border cursor-pointer"
                            : "border-transparent text-muted-foreground/45 cursor-not-allowed",
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="inline-flex items-center gap-1">
                        <span className="font-mono text-[10px] opacity-70 tabular-nums">0{s}</span>
                        {label}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Draft resume banner */}
              {resumableDraft && (
                <div
                  role="region"
                  aria-label="Saved onboarding draft"
                  className="mb-5 rounded-md border border-border bg-muted/40 px-3 py-2.5 text-xs space-y-2"
                >
                  <p className="text-foreground font-medium">
                    저장된 온보딩 설정이 있습니다
                    {resumableDraft.companyName.trim() ? ` (${resumableDraft.companyName.trim()})` : ""}.
                  </p>
                  <div className="flex items-center gap-2">
                    <Button size="sm" className="h-7 px-2.5 text-xs" onClick={handleResumeDraft}>
                      이전 설정 이어서 하기
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={handleStartFresh}>
                      새로 시작
                    </Button>
                  </div>
                </div>
              )}

              {/* Step 1 */}
              {step === 1 && (
                <div className="space-y-5">
                  <StepHeader
                    icon={Building2}
                    title="Name your company"
                    description="This is the organization your agents will work for."
                  />
                  <div className="mt-3 group">
                    <label
                      htmlFor="onboarding-company-name"
                      className={cn(
                        "text-xs mb-1 block transition-colors",
                        companyName.trim()
                          ? "text-foreground"
                          : "text-muted-foreground group-focus-within:text-foreground",
                      )}
                    >
                      Company name
                    </label>
                    <input
                      id="onboarding-company-name"
                      className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                      placeholder="Acme Corp"
                      value={companyName}
                      onChange={(e) => { setCompanyName(e.target.value); setError(null); }}
                      autoFocus
                    />
                  </div>
                </div>
              )}

              {/* Step 2 */}
              {step === 2 && (
                <div className="space-y-5">
                  <StepHeader
                    icon={Bot}
                    title="Create your first agent"
                    description="Choose how this agent will run work."
                  />
                  <div>
                    <label htmlFor="onboarding-agent-name" className="text-xs text-muted-foreground mb-1 block">
                      Agent name
                    </label>
                    <input
                      id="onboarding-agent-name"
                      className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                      placeholder="CEO"
                      value={agentName}
                      onChange={(e) => { setAgentName(e.target.value); setError(null); }}
                      autoFocus
                    />
                  </div>

                  <div>
                    <label id="onboarding-adapter-type-label" className="text-xs text-muted-foreground mb-2 block">
                      Adapter type
                    </label>
                    <div role="group" aria-labelledby="onboarding-adapter-type-label" className="grid grid-cols-2 gap-2">
                      {PRIMARY_ADAPTER_OPTIONS.map(renderAdapterCard)}
                    </div>

                    <button
                      type="button"
                      aria-expanded={showMoreAdapters}
                      aria-controls="onboarding-more-adapters"
                      className="flex items-center gap-1.5 mt-3 text-xs text-muted-foreground hover:text-foreground transition-colors"
                      onClick={() => setShowMoreAdapters((v) => !v)}
                    >
                      <ChevronDown className={cn("h-3 w-3 transition-transform", showMoreAdapters ? "rotate-0" : "-rotate-90")} />
                      More Agent Adapter Types
                    </button>

                    {showMoreAdapters && (
                      <div id="onboarding-more-adapters" className="grid grid-cols-2 gap-2 mt-2">
                        {MORE_ADAPTER_OPTIONS.map(renderAdapterCard)}
                      </div>
                    )}
                  </div>

                  {isLocalAdapter && (
                    <div className="space-y-3">
                      <div>
                        <label className="text-xs text-muted-foreground mb-1 block">Model</label>
                        <Popover
                          open={modelOpen}
                          onOpenChange={(next) => {
                            setModelOpen(next);
                            if (!next) setModelSearch("");
                          }}
                        >
                          <PopoverTrigger asChild>
                            <button
                              type="button"
                              className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-sm hover:bg-accent/50 transition-colors w-full justify-between"
                            >
                              <span className={cn(!model && "text-muted-foreground")}>
                                {selectedModel ? selectedModel.label : model || "Default"}
                              </span>
                              <ChevronDown className="h-3 w-3 text-muted-foreground" />
                            </button>
                          </PopoverTrigger>
                          <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-1" align="start">
                            <input
                              aria-label="Search models"
                              className="w-full px-2 py-1.5 text-xs bg-transparent outline-none border-b border-border mb-1 placeholder:text-muted-foreground/50"
                              placeholder="Search models..."
                              value={modelSearch}
                              onChange={(e) => setModelSearch(e.target.value)}
                              autoFocus
                            />
                            <button
                              type="button"
                              className={cn("flex items-center gap-2 w-full px-2 py-1.5 text-sm rounded hover:bg-accent/50", !model && "bg-accent")}
                              onClick={() => { setModel(""); setError(null); setModelOpen(false); }}
                            >
                              Default
                            </button>
                            <div className="max-h-[240px] overflow-y-auto">
                              {sortedModels.map((m) => (
                                <button
                                  key={m.id}
                                  type="button"
                                  className={cn("flex items-center w-full px-2 py-1.5 text-sm rounded hover:bg-accent/50", m.id === model && "bg-accent")}
                                  onClick={() => { setModel(m.id); setError(null); setModelOpen(false); }}
                                >
                                  <span className="block w-full text-left truncate" title={m.id}>{m.label}</span>
                                </button>
                              ))}
                            </div>
                            {filteredModels.length === 0 && (
                              <p className="px-2 py-1.5 text-xs text-muted-foreground">No models discovered.</p>
                            )}
                          </PopoverContent>
                        </Popover>
                      </div>
                    </div>
                  )}

                  {isLocalAdapter && (
                    <div className="space-y-2 rounded-md border border-border p-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-medium">Adapter environment check</p>
                          <p className="text-[11px] text-muted-foreground">
                            Runs a live probe that asks the adapter CLI to respond with hello.
                          </p>
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2.5 text-xs"
                          disabled={adapterEnvLoading || probingEnv}
                          onClick={() => void runAdapterEnvironmentTest()}
                        >
                          {adapterEnvLoading ? "Testing..." : "Test now"}
                        </Button>
                      </div>

                      {adapterEnvError && (
                        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive">
                          {adapterEnvError}
                        </div>
                      )}

                      {adapterEnvResult && adapterEnvResult.status === "pass" ? (
                        <div
                          role="status"
                          aria-live="polite"
                          className="flex items-center gap-2 rounded-md border border-green-300 dark:border-green-500/40 bg-green-50 dark:bg-green-500/10 px-3 py-2 text-xs text-green-700 dark:text-green-300 animate-in fade-in slide-in-from-bottom-1 duration-300"
                        >
                          <Check className="h-3.5 w-3.5 shrink-0" />
                          <span className="font-medium">Passed</span>
                        </div>
                      ) : adapterEnvResult ? (
                        <AdapterEnvironmentResult result={adapterEnvResult} />
                      ) : null}

                      {shouldSuggestUnsetAnthropicApiKey && (
                        <div className="rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-2.5 py-2 space-y-2">
                          <p className="text-[11px] text-[var(--pw-token-warning-text)] leading-relaxed">
                            Claude failed while <span className="font-mono">ANTHROPIC_API_KEY</span> is set. You can clear it in this CEO adapter config and retry the probe.
                          </p>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2.5 text-xs"
                            disabled={adapterEnvLoading || unsetAnthropicLoading}
                            onClick={() => void handleUnsetAnthropicApiKey()}
                          >
                            {unsetAnthropicLoading ? "Retrying..." : "Unset ANTHROPIC_API_KEY"}
                          </Button>
                        </div>
                      )}

                      {showProbeFailGate && (
                        <div role="alert" className="rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-2.5 py-2 space-y-2">
                          <p className="text-[11px] text-[var(--pw-token-warning-text)] leading-relaxed">
                            Environment check failed. Fix the adapter setup and retry, or proceed anyway to create the agent.
                          </p>
                          <div className="flex items-center gap-2">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={adapterEnvLoading || probingEnv || loading}
                              onClick={() => { setProbeFailPending(false); void runAdapterEnvironmentTest(); }}
                            >
                              Retry test
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="h-7 px-2.5 text-xs"
                              disabled={!agentName.trim() || adapterEnvLoading || probingEnv || loading}
                              onClick={() => void handleStep2Next({ bypassProbeFail: true })}
                            >
                              Proceed anyway
                            </Button>
                          </div>
                        </div>
                      )}

                      {adapterEnvResult && adapterEnvResult.status === "fail" && (
                        <div className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-[11px] space-y-1.5">
                          <p className="font-medium">Manual debug</p>
                          <p className="text-muted-foreground font-mono break-all">
                            {adapterPreset.buildDebugCommand(effectiveAdapterCommand)}
                          </p>
                          <p className="text-muted-foreground">
                            Prompt: <span className="font-mono">Respond with hello.</span>
                          </p>
                          <p className="text-muted-foreground">
                            {adapterPreset.authHint.prefix}
                            <span className="font-mono">{adapterPreset.authHint.primaryCmd}</span>
                            {adapterPreset.authHint.middle}
                            {adapterPreset.authHint.secondaryCmd && (
                              <span className="font-mono">{adapterPreset.authHint.secondaryCmd}</span>
                            )}
                            {adapterPreset.authHint.suffix}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Step 3 */}
              {step === 3 && (
                <div className="space-y-5">
                  <StepHeader
                    icon={ListTodo}
                    title="Give it something to do"
                    description="Give your agent a small piece of work to start with - a bug fix, a research question, writing a script."
                  />
                  <div>
                    <p className="text-xs text-muted-foreground mb-1.5">Quick starter templates</p>
                    <div className="flex flex-wrap gap-1.5">
                      {STARTER_TASK_TEMPLATES.map((tpl) => {
                        const selected = taskTitle === tpl.title && taskDescription === tpl.description;
                        return (
                          <button
                            key={tpl.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setTaskTitle(tpl.title);
                              setTaskDescription(tpl.description);
                              setError(null);
                            }}
                            className={cn(
                              "rounded-md border px-2.5 py-1 text-xs transition-colors",
                              selected
                                ? "border-foreground bg-accent text-foreground font-medium"
                                : "border-border bg-card text-muted-foreground hover:text-foreground hover:bg-accent/50",
                            )}
                          >
                            {tpl.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div>
                    <label htmlFor="onboarding-task-title" className="text-xs text-muted-foreground mb-1 block">
                      Work item title
                    </label>
                    <input
                      id="onboarding-task-title"
                      className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50"
                      placeholder="e.g. Research competitor pricing"
                      value={taskTitle}
                      onChange={(e) => { setTaskTitle(e.target.value); setError(null); }}
                      autoFocus
                    />
                  </div>
                  <div>
                    <label htmlFor="onboarding-task-description" className="text-xs text-muted-foreground mb-1 block">
                      Description (optional)
                    </label>
                    <textarea
                      id="onboarding-task-description"
                      ref={textareaRef}
                      className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50 resize-none min-h-[120px] max-h-[300px] overflow-y-auto"
                      placeholder="Add more detail about what the agent should do..."
                      value={taskDescription}
                      onChange={(e) => { setTaskDescription(e.target.value); setError(null); }}
                    />
                  </div>
                </div>
              )}

              {/* Step 4 */}
              {step === 4 && (
                <div className="space-y-5">
                  <StepHeader
                    icon={Rocket}
                    title="Ready to launch"
                    description="Everything is set up. Launching now will create the starter work item, wake the agent, and open it."
                  />
                  {launchBlockReason && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-3 py-2 text-xs text-[var(--pw-token-warning-text)]"
                    >
                      {launchBlockReason}
                    </div>
                  )}
                  <div className="border border-border divide-y divide-border">
                    {[
                      { icon: Building2, primary: resolvedCompanyName, secondary: "Company" },
                      { icon: Bot, primary: agentName, secondary: getUIAdapter(adapterType).label },
                      { icon: ListTodo, primary: taskTitle, secondary: "Work Item" },
                    ].map(({ icon: Icon, primary, secondary }) => (
                      <div key={secondary} className="flex items-center gap-3 px-3 py-2.5">
                        <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-medium truncate">{primary}</p>
                          <p className="text-xs text-muted-foreground">{secondary}</p>
                        </div>
                        <Check className="h-4 w-4 text-green-500 shrink-0" />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {error && (
                <div className="mt-3">
                  <p className="text-xs text-destructive" role="alert">{error}</p>
                </div>
              )}

              {/* Footer navigation */}
              <div className="flex items-center justify-between mt-8">
                <div>
                  {step > effectiveInitialStep && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setStep(Math.max(effectiveInitialStep, step - 1) as Step)}
                      disabled={loading || probingEnv}
                    >
                      <ArrowLeft className="h-3.5 w-3.5 mr-1" />
                      Back
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    disabled={footerAction.disabled}
                    title={footerAction.title}
                    onClick={footerAction.onClick}
                  >
                    {footerAction.busy ? (
                      <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                    ) : (
                      <ArrowRight className="h-3.5 w-3.5 mr-1" />
                    )}
                    {footerAction.label}
                  </Button>
                </div>
              </div>
            </div>
          </div>

          {/* Right half — ASCII art (hidden on mobile) */}
          <div
            className={cn(
              "hidden md:block overflow-hidden bg-[#1d1d1d] transition-[width,opacity] duration-500 ease-in-out",
              step === 1 ? "w-1/2 opacity-100" : "w-0 opacity-0",
            )}
          >
            <AsciiArtAnimation />
          </div>
        </div>
      </DialogPortal>
    </Dialog>
  );
}

function StepHeader({
  icon: Icon,
  title,
  description,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description: string;
}) {
  return (
    <div className="flex items-center gap-3 mb-1">
      <div className="bg-muted/50 p-2">
        <Icon className="h-5 w-5 text-muted-foreground" />
      </div>
      <div>
        <h3 className="font-medium">{title}</h3>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
    </div>
  );
}

function AdapterEnvironmentResult({ result }: { result: AdapterEnvironmentTestResult }) {
  const statusLabel =
    result.status === "pass" ? "Passed" : result.status === "warn" ? "Warnings" : "Failed";
  const statusClass =
    result.status === "pass"
      ? "text-green-700 dark:text-green-300 border-green-300 dark:border-green-500/40 bg-green-50 dark:bg-green-500/10"
      : result.status === "warn"
        ? "text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/10"
        : "text-red-700 dark:text-red-300 border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10";

  return (
    <div role="status" aria-live="polite" className={`rounded-md border px-2.5 py-2 text-[11px] ${statusClass}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{statusLabel}</span>
        <span className="opacity-80">{new Date(result.testedAt).toLocaleTimeString()}</span>
      </div>
      <div className="mt-1.5 space-y-1">
        {result.checks.map((check, idx) => (
          <div key={`${check.code}-${idx}`} className="leading-relaxed break-words">
            <span className="font-medium uppercase tracking-wide opacity-80">{check.level}</span>
            <span className="mx-1 opacity-60">·</span>
            <span>{check.message}</span>
            {check.detail && <span className="block opacity-75 break-all">({check.detail})</span>}
            {check.hint && <span className="block opacity-90 break-words">Hint: {check.hint}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
