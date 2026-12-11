import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { AlertCircle, CheckCircle2, ChevronDown, RefreshCw, Terminal, XCircle } from "lucide-react";
import { channelApi } from "../api/channel";
import { BOT_CTA, BOT_KIND_LABELS, formatCountLabel } from "../lib/bot-copy";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";

export type ChannelConnectionStatus = "unknown" | "checking" | "connected" | "error";

interface ChannelDebugSandboxProps {
  companyId: string;
  isConfigured: boolean;
  canWrite: boolean;
  configuredBotUsername?: string | null;
  enabled?: boolean;
  onStatusChange?: (status: ChannelConnectionStatus, botUsername?: string) => void;
}

interface DebugResult {
  status: ChannelConnectionStatus;
  botUsername?: string;
  latencyMs?: number;
  error?: string;
}

const BADGE_BASE = "shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium";
const STATUS_STYLE: Record<ChannelConnectionStatus, string> = {
  unknown: "border-border bg-muted text-muted-foreground",
  checking: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  connected: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  error: "border-destructive/30 bg-destructive/10 text-destructive",
};
const STATUS_TEXT: Record<ChannelConnectionStatus, string> = {
  unknown: "미검증", checking: "확인 중", connected: "연결됨", error: "연결 실패",
};
const PLANNED_CHANNELS = [
  { id: "slack", name: `Slack · ${BOT_KIND_LABELS.slack}`, detail: "워크스페이스 앱 및 이벤트 수신 어댑터" },
  { id: "discord", name: `Discord · ${BOT_KIND_LABELS.discord}`, detail: "서버 봇 및 슬래시 명령 게이트웨이" },
  { id: "kakaotalk", name: `KakaoTalk · ${BOT_KIND_LABELS.kakaotalk}`, detail: "비즈니스 채널 웹훅 및 알림 발송" },
] as const;

const TOKEN_PATTERN = /\b\d{6,}:[A-Za-z0-9_-]{16,}\b/g;
const sanitizeError = (raw: string) => raw.replace(TOKEN_PATTERN, "[보안상 가려짐]");

function getRecoveryHint(rawError: string): string {
  const lower = rawError.toLowerCase();
  if (lower.includes("mismatch")) return "입력한 봇 사용자명이 토큰의 실제 봇 아이디와 다릅니다. @ 없이 정확한 아이디로 수정한 뒤 다시 저장하세요.";
  if (lower.includes("unauthorized") || lower.includes("401") || lower.includes("token")) return "@BotFather에서 발급한 최신 봇 토큰인지 확인한 뒤 새 토큰을 붙여넣고 다시 저장하세요.";
  if (lower.includes("not configured")) return "먼저 봇 토큰과 사용자명을 저장한 뒤 연결 확인을 실행하세요.";
  return "네트워크 상태와 봇 토큰을 확인한 뒤 잠시 후 다시 연결 확인을 실행하세요.";
}

export function ChannelDebugSandbox({
  companyId, isConfigured, canWrite, configuredBotUsername, enabled, onStatusChange,
}: ChannelDebugSandboxProps) {
  const [result, setResult] = useState<DebugResult>({ status: "unknown" });

  useEffect(() => {
    setResult({ status: "unknown" });
    onStatusChange?.("unknown");
  }, [companyId, isConfigured, onStatusChange]);

  const testMutation = useMutation({
    mutationFn: async () => {
      const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
      const started = now();
      const response = await channelApi.test(companyId);
      return { response, latencyMs: Math.max(1, Math.round(now() - started)) };
    },
    onMutate: () => { setResult({ status: "checking" }); onStatusChange?.("checking"); },
    onSuccess: ({ response, latencyMs }) => {
      if (response.ok) {
        setResult({ status: "connected", botUsername: response.botUsername, latencyMs });
        onStatusChange?.("connected", response.botUsername);
        return;
      }
      const cleanError = sanitizeError(response.error ?? "텔레그램 응답을 확인하지 못했습니다.");
      setResult({ status: "error", botUsername: response.botUsername, latencyMs, error: cleanError });
      onStatusChange?.("error", response.botUsername);
    },
    onError: (err) => {
      const cleanError = sanitizeError(err instanceof Error ? err.message : "연결 확인 요청이 실패했습니다.");
      setResult({ status: "error", error: cleanError });
      onStatusChange?.("error");
    },
  });

  const routeLabel = !isConfigured ? "설정 필요" : enabled ? "실시간 수신 활성" : "일시중지됨";
  const resolvedBot = result.botUsername ?? configuredBotUsername ?? null;
  const StatusIcon = result.status === "connected" ? CheckCircle2 : result.status === "error" ? XCircle : result.status === "checking" ? RefreshCw : AlertCircle;

  return (
    <section data-testid="channel-debug-sandbox" aria-label="연결 검증 및 디버그 샌드박스" className="space-y-3 rounded-xl border border-border bg-muted/35 p-3.5 tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <h3 className="truncate text-balance text-xs font-semibold text-foreground">연결 검증 및 디버그 샌드박스</h3>
          <span data-testid="telegram-connection-badge" className={cn(BADGE_BASE, STATUS_STYLE[result.status])}>{STATUS_TEXT[result.status]}</span>
        </div>
        <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 text-xs"
          onClick={() => { if (canWrite) testMutation.mutate(); }}
          disabled={!isConfigured || testMutation.isPending || !canWrite}
          title={!canWrite ? "채널 연결 확인은 멤버 이상 권한이 필요합니다." : !isConfigured ? "먼저 봇 토큰과 사용자명을 저장하세요." : undefined}>
          <RefreshCw className={cn("mr-1.5 size-3.5", testMutation.isPending && "animate-spin")} aria-hidden="true" />
          {testMutation.isPending ? "확인 중..." : BOT_CTA.testConnection}
        </Button>
      </div>

      <div aria-live="polite" className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-background/80 p-2.5 text-xs sm:grid-cols-3">
        <div className="min-w-0 space-y-0.5">
          <span className="text-[11px] text-muted-foreground">봇 연결 상태</span>
          <p className={cn("flex items-center gap-1.5 truncate font-medium", result.status === "connected" ? "text-emerald-700 dark:text-emerald-300" : result.status === "error" ? "text-destructive" : "text-foreground")}>
            <StatusIcon className={cn("size-3.5 shrink-0", result.status === "checking" && "animate-spin")} aria-hidden="true" />
            <span className="truncate">{STATUS_TEXT[result.status]}{resolvedBot ? ` (@${resolvedBot})` : ""}</span>
          </p>
        </div>
        <div className="min-w-0 space-y-0.5">
          <span className="text-[11px] text-muted-foreground">응답 지연</span>
          <p className="truncate font-mono font-medium text-foreground">{result.latencyMs != null ? `${result.latencyMs}ms` : "—"}</p>
        </div>
        <div className="min-w-0 space-y-0.5">
          <span className="text-[11px] text-muted-foreground">수신 라우팅</span>
          <p className="truncate font-medium text-foreground">{routeLabel}</p>
        </div>
      </div>

      {result.status === "error" && result.error && (
        <div role="alert" data-testid="channel-debug-recovery" className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
          <p className="font-medium text-destructive">{result.error}</p>
          <p className="text-pretty text-muted-foreground">{getRecoveryHint(result.error)}</p>
        </div>
      )}

      <details data-testid="planned-channels-disclosure" className="group rounded-lg border border-border bg-background/60 px-3 py-2">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span>지원 예정 채널 ({formatCountLabel(PLANNED_CHANNELS.length, "채널")})</span>
          <ChevronDown className="size-3.5 shrink-0 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        <ul className="mt-2.5 space-y-1.5 border-t border-border pt-2.5 text-xs">
          {PLANNED_CHANNELS.map((ch) => (
            <li key={ch.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0"><span className="font-medium text-foreground">{ch.name}</span><span className="ml-2 text-muted-foreground">{ch.detail}</span></div>
              <span className={cn(BADGE_BASE, STATUS_STYLE.unknown)}>연동 준비 중</span>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
