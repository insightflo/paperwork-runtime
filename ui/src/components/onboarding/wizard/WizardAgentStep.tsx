import { useMemo, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AdapterEnvironmentTestResult } from "@paperwork/shared";
import { Bot, Check, ChevronDown, Code, Copy, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { agentsApi } from "../../../api/agents";
import { extractProviderIdWithFallback } from "../../../lib/model-utils";
import { queryKeys } from "../../../lib/queryKeys";
import { cn } from "../../../lib/utils";
import { useOnboardingReadiness } from "../useOnboardingReadiness";
import type { WizardAdapterPreset, WizardAdapterType } from "./adapterPresets";

interface AdapterCardOption {
  value: WizardAdapterType; label: string; icon: ComponentType<{ className?: string }>; desc: string; recommended?: boolean;
}

export const PRIMARY_ADAPTER_OPTIONS: readonly AdapterCardOption[] = [
  { value: "claude_local" as const, label: "Claude Code", icon: Sparkles, desc: "로컬 Claude 에이전트", recommended: true },
  { value: "codex_local" as const, label: "Codex", icon: Code, desc: "로컬 Codex 에이전트", recommended: true },
];

export const MORE_ADAPTER_OPTIONS: readonly AdapterCardOption[] = [
  { value: "pi_local" as const, label: "Pi", icon: Bot, desc: "로컬 Pi 에이전트" },
  { value: "devin_local" as const, label: "Devin (local)", icon: Bot, desc: "SWE-2 Flash / 2.1 로컬 CLI" },
  { value: "commandcode_local" as const, label: "Command Code", icon: Code, desc: "로컬 Command Code 에이전트" },
];

export interface WizardAgentStepProps {
  createdCompanyId: string | null;
  agentName: string;
  onAgentNameChange: (value: string) => void;
  adapterType: WizardAdapterType;
  onSelectAdapterType: (nextType: WizardAdapterType) => void;
  isLocalAdapter: boolean;
  adapterPreset: WizardAdapterPreset;
  effectiveAdapterCommand: string;
  model: string;
  onSelectModel: (modelId: string) => void;
  adapterEnvResult: AdapterEnvironmentTestResult | null;
  adapterEnvError: string | null;
  adapterEnvLoading: boolean;
  probingEnv: boolean;
  loading: boolean;
  showProbeFailGate: boolean;
  shouldSuggestUnsetAnthropicApiKey: boolean;
  unsetAnthropicLoading: boolean;
  onRunAdapterEnvTest: () => void;
  onRetryProbe: () => void;
  onProceedAnyway: () => void;
  onUnsetAnthropicApiKey: () => void;
  onOverlayOpenChange?: (open: boolean) => void;
}

export function WizardAgentStep(props: WizardAgentStepProps) {
  const {
    createdCompanyId, agentName, onAgentNameChange, adapterType, onSelectAdapterType,
    isLocalAdapter, adapterPreset, effectiveAdapterCommand, model, onSelectModel,
    adapterEnvResult, adapterEnvError, adapterEnvLoading, probingEnv, loading,
    showProbeFailGate, shouldSuggestUnsetAnthropicApiKey, unsetAnthropicLoading,
    onRunAdapterEnvTest, onRetryProbe, onProceedAnyway, onUnsetAnthropicApiKey, onOverlayOpenChange,
  } = props;
  const [showMoreAdapters, setShowMoreAdapters] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const { readiness } = useOnboardingReadiness({ enabled: true });
  const { data: adapterModels } = useQuery({
    queryKey: createdCompanyId ? queryKeys.agents.adapterModels(createdCompanyId, adapterType) : ["agents", "none", "adapter-models", adapterType],
    queryFn: () => agentsApi.adapterModels(createdCompanyId!, adapterType),
    enabled: Boolean(createdCompanyId),
  });

  const selectedModel = (adapterModels ?? []).find((m) => m.id === model);
  const sortedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return (adapterModels ?? [])
      .filter((entry) => !q || entry.id.toLowerCase().includes(q) || entry.label.toLowerCase().includes(q) || extractProviderIdWithFallback(entry.id, "").toLowerCase().includes(q))
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [adapterModels, modelSearch]);

  const authSnippet = adapterPreset.authHint.secondaryCmd
    ? `${adapterPreset.authHint.primaryCmd} && ${adapterPreset.authHint.secondaryCmd}`
    : adapterPreset.authHint.primaryCmd;
  const showSetupSnippet = Boolean(adapterEnvResult && (adapterEnvResult.status === "fail" || adapterEnvResult.status === "warn"));

  async function handleCopySnippet() {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) await navigator.clipboard.writeText(authSnippet);
      setCopiedSnippet(true);
      window.setTimeout(() => setCopiedSnippet(false), 2000);
    } catch { /* ignore restricted clipboard */ }
  }

  const renderAdapterCard = (opt: AdapterCardOption) => {
    const status = readiness?.adapters?.[opt.value];
    const ready = status ? status.registered && status.envReady : null;
    return (
      <button key={opt.value} type="button" aria-pressed={adapterType === opt.value} onClick={() => onSelectAdapterType(opt.value)} className={cn("relative flex flex-col items-center gap-1.5 rounded-md border p-3 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", adapterType === opt.value ? "border-foreground bg-accent" : "border-border hover:bg-accent/50")}>
        {opt.recommended && <span className="absolute -top-1.5 right-1.5 rounded-full bg-[var(--pw-token-accent)] px-1.5 py-0.5 text-[9px] font-semibold leading-none text-primary-foreground">추천</span>}
        <opt.icon className="h-4 w-4" aria-hidden="true" />
        <span className="font-medium">{opt.label}</span>
        <span className="text-[10px] text-muted-foreground">{opt.desc}</span>
        {ready !== null && (
          <span className={cn("mt-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none", ready ? "border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]" : "border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]")}>
            {ready ? "준비됨" : "설정 필요"}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className="space-y-5">
      <div>
        <label htmlFor="onboarding-agent-name" className="mb-1 block text-xs text-muted-foreground">에이전트 이름</label>
        <input id="onboarding-agent-name" className="w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-ring placeholder:text-muted-foreground/50" placeholder="CEO" value={agentName} onChange={(e) => onAgentNameChange(e.target.value)} autoFocus />
      </div>

      <div>
        <label id="onboarding-adapter-type-label" className="mb-2 block text-xs text-muted-foreground">어댑터 유형</label>
        <div role="group" aria-labelledby="onboarding-adapter-type-label" className="grid grid-cols-2 gap-2">{PRIMARY_ADAPTER_OPTIONS.map(renderAdapterCard)}</div>
        <button type="button" aria-expanded={showMoreAdapters} aria-controls="onboarding-more-adapters" className="mt-3 flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground" onClick={() => setShowMoreAdapters((v) => !v)}>
          <ChevronDown aria-hidden="true" className={cn("h-3 w-3 transition-transform", showMoreAdapters ? "rotate-0" : "-rotate-90")} />추가 어댑터 보기
        </button>
        {showMoreAdapters && <div id="onboarding-more-adapters" className="mt-2 grid grid-cols-2 gap-2">{MORE_ADAPTER_OPTIONS.map(renderAdapterCard)}</div>}
      </div>

      {isLocalAdapter && (
        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">모델</label>
            <Popover open={modelOpen} onOpenChange={(next) => { setModelOpen(next); onOverlayOpenChange?.(next); if (!next) setModelSearch(""); }}>
              <PopoverTrigger asChild>
                <button type="button" className="inline-flex w-full items-center justify-between gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-sm transition-colors hover:bg-accent/50">
                  <span className={cn(!model && "text-muted-foreground")}>{selectedModel ? selectedModel.label : model || "기본값"}</span>
                  <ChevronDown aria-hidden="true" className="h-3 w-3 text-muted-foreground" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-1" align="start">
                <input aria-label="모델 검색" className="mb-1 w-full border-b border-border bg-transparent px-2 py-1.5 text-xs outline-none placeholder:text-muted-foreground/50" placeholder="모델 검색..." value={modelSearch} onChange={(e) => setModelSearch(e.target.value)} autoFocus />
                <button type="button" className={cn("flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-accent/50", !model && "bg-accent")} onClick={() => { onSelectModel(""); setModelOpen(false); onOverlayOpenChange?.(false); }}>기본값</button>
                <div className="max-h-[240px] overflow-y-auto">
                  {sortedModels.map((m) => (
                    <button key={m.id} type="button" className={cn("flex w-full items-center rounded px-2 py-1.5 text-sm hover:bg-accent/50", m.id === model && "bg-accent")} onClick={() => { onSelectModel(m.id); setModelOpen(false); onOverlayOpenChange?.(false); }}>
                      <span className="block w-full truncate text-left" title={m.id}>{m.label}</span>
                    </button>
                  ))}
                </div>
                {sortedModels.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">사용 가능한 모델이 없습니다.</p>}
              </PopoverContent>
            </Popover>
          </div>

          <div className="space-y-2 rounded-md border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs font-medium">어댑터 환경 점검</p>
                <p className="text-[11px] text-muted-foreground">로컬 어댑터 CLI가 정상 응답하는지 실시간으로 확인합니다.</p>
              </div>
              <Button size="sm" variant="outline" className="h-7 shrink-0 px-2.5 text-xs" disabled={adapterEnvLoading || probingEnv} onClick={onRunAdapterEnvTest}>
                {adapterEnvLoading ? "점검 중..." : "지금 테스트"}
              </Button>
            </div>
            {adapterEnvError && <div role="alert" className="rounded-md border border-[var(--pw-token-danger)]/40 bg-[var(--pw-token-danger-soft)] px-2.5 py-2 text-[11px] text-[var(--pw-token-danger-text)]">{adapterEnvError}</div>}
            {adapterEnvResult && adapterEnvResult.status === "pass" ? (
              <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-md border border-[var(--pw-token-success)]/40 bg-[var(--pw-token-success-soft)] px-3 py-2 text-xs text-[var(--pw-token-success-text)]">
                <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                <span className="font-medium">통과됨</span>
              </div>
            ) : adapterEnvResult ? <AdapterEnvResultCard result={adapterEnvResult} /> : null}
            {shouldSuggestUnsetAnthropicApiKey && (
              <div className="space-y-2 rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-2.5 py-2">
                <p className="text-[11px] leading-relaxed text-[var(--pw-token-warning-text)]"><span className="font-mono">ANTHROPIC_API_KEY</span>가 설정된 상태에서 Claude 점검에 실패했습니다. 키를 비우고 다시 점검할 수 있습니다.</p>
                <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={adapterEnvLoading || unsetAnthropicLoading} onClick={onUnsetAnthropicApiKey}>
                  {unsetAnthropicLoading ? "다시 시도 중..." : "ANTHROPIC_API_KEY 해제 후 재시도"}
                </Button>
              </div>
            )}
            {showProbeFailGate && (
              <div role="alert" className="space-y-2 rounded-md border border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] px-2.5 py-2">
                <p className="text-[11px] leading-relaxed text-[var(--pw-token-warning-text)]">환경 점검에 실패했습니다. 어댑터 설정을 확인하고 다시 테스트하거나, 그대로 진행해 에이전트를 생성할 수 있습니다.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={adapterEnvLoading || probingEnv || loading} onClick={onRetryProbe}>다시 테스트</Button>
                  <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs" disabled={!agentName.trim() || adapterEnvLoading || probingEnv || loading} onClick={onProceedAnyway}>무시하고 계속</Button>
                </div>
              </div>
            )}
            {showSetupSnippet && (
              <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">CLI 설치·인증 명령어</span>
                  <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" aria-label="CLI 인증 명령어 복사" onClick={() => void handleCopySnippet()}>
                    {copiedSnippet ? <Check aria-hidden="true" className="mr-1 h-3 w-3" /> : <Copy aria-hidden="true" className="mr-1 h-3 w-3" />}
                    {copiedSnippet ? "복사됨" : "명령어 복사"}
                  </Button>
                </div>
                <code className="block break-all rounded bg-background/80 px-2 py-1 font-mono text-[11px] text-foreground">{authSnippet}</code>
                <p className="break-all font-mono text-[10px] text-muted-foreground">수동 확인: {adapterPreset.buildDebugCommand(effectiveAdapterCommand)}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function AdapterEnvResultCard({ result }: { result: AdapterEnvironmentTestResult }) {
  const statusLabel = result.status === "pass" ? "통과됨" : result.status === "warn" ? "경고" : "실패";
  const statusClass = result.status === "warn"
    ? "border-[var(--pw-token-warning)]/40 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]"
    : "border-[var(--pw-token-danger)]/40 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]";
  return (
    <div role="status" aria-live="polite" className={cn("rounded-md border px-2.5 py-2 text-[11px]", statusClass)}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{statusLabel}</span>
        <span className="opacity-80">{new Date(result.testedAt).toLocaleTimeString()}</span>
      </div>
      <div className="mt-1.5 space-y-1">
        {result.checks.map((check, idx) => (
          <div key={`${check.code}-${idx}`} className="break-words leading-relaxed">
            <span className="font-medium uppercase tracking-wide opacity-80">{check.level}</span> · <span>{check.message}</span>
            {check.detail && <span className="block break-all opacity-75">({check.detail})</span>}
            {check.hint && <span className="block break-words opacity-90">도움말: {check.hint}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
