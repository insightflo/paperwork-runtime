import { useMemo } from "react";
import type { ProviderQuotaResult, QuotaWindow } from "@paperwork/shared";
import type { DashboardTelemetryHost, DashboardTelemetryWindow, DgateDashboardBridgeResponse } from "@/api/dashboard";
import { Link } from "@/lib/router";
import { cn, providerDisplayName } from "@/lib/utils";

export interface HealthAndQuotaPanelProps {
  window: DashboardTelemetryWindow;
  onWindowChange: (window: DashboardTelemetryWindow) => void;
  host?: DashboardTelemetryHost | null;
  dgate?: DgateDashboardBridgeResponse | null;
  quotas?: ProviderQuotaResult[];
  loading?: boolean;
  quotasLoading?: boolean;
  className?: string;
}

const WINDOW_OPTIONS: { value: DashboardTelemetryWindow; label: string }[] = [
  { value: "10m", label: "10분" },
  { value: "1h", label: "1시간" },
  { value: "6h", label: "6시간" },
  { value: "24h", label: "1일" },
];

const DOT_SEGMENTS = 20;
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const METRIC_CARD_CLASS = "rounded-md border border-border bg-muted/45 px-3 py-2.5";

interface QuotaCardEntry {
  key: string;
  provider: string;
  providerLabel: string;
  windowLabel: string;
  usedPercent: number | null;
  valueLabel: string | null;
  resetsAt: string | null;
}

function clampPct(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function formatResetCountdown(resetsAt: string | null): string {
  if (!resetsAt) return "초기화 미정";
  const target = new Date(resetsAt).getTime();
  if (!Number.isFinite(target)) return "초기화 미정";
  const diffMs = target - Date.now();
  if (diffMs <= 0) return "곧 초기화";
  const totalMin = Math.floor(diffMs / 60_000);
  if (totalMin < 60) return `${totalMin}분 후`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hours < 24) return remMin > 0 ? `${hours}시간 ${remMin}분 후` : `${hours}시간 후`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}일 ${remHours}시간 후` : `${days}일 후`;
}

function resourceBarColor(pct: number): string {
  if (pct >= 90) return "bg-[var(--pw-token-danger)]";
  if (pct >= 75) return "bg-[var(--pw-token-warning)]";
  return "bg-[var(--pw-token-success)]";
}

function quotaDotColor(usedPct: number): string {
  if (usedPct >= 90) return "bg-[var(--pw-token-danger)]";
  if (usedPct >= 70) return "bg-[var(--pw-token-warning)]";
  return "bg-[var(--pw-token-success)]";
}

function quotaTextColor(usedPct: number | null): string {
  if (usedPct === null) return "text-muted-foreground";
  if (usedPct >= 90) return "text-[var(--pw-token-danger-text)]";
  if (usedPct >= 70) return "text-[var(--pw-token-warning-text)]";
  return "text-[var(--pw-token-success-text)]";
}

function flattenQuotaCards(results: readonly ProviderQuotaResult[] | undefined): QuotaCardEntry[] {
  if (!Array.isArray(results)) return [];
  const entries: QuotaCardEntry[] = [];
  for (const item of results) {
    if (!item.ok || !Array.isArray(item.windows) || item.windows.length === 0) continue;
    const providerLabel = providerDisplayName(item.provider);
    for (const win of item.windows as QuotaWindow[]) {
      const pct = clampPct(win.usedPercent);
      if (pct === null && !win.valueLabel) continue;
      entries.push({
        key: `${item.provider}:${win.label}`,
        provider: item.provider,
        providerLabel,
        windowLabel: win.label,
        usedPercent: pct,
        valueLabel: win.valueLabel,
        resetsAt: win.resetsAt,
      });
    }
  }
  return entries.sort((a, b) => (b.usedPercent ?? -1) - (a.usedPercent ?? -1));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function HealthAndQuotaPanel({
  window: activeWindow,
  onWindowChange,
  host,
  dgate,
  quotas,
  loading = false,
  quotasLoading = false,
  className,
}: HealthAndQuotaPanelProps) {
  const sys = dgate?.available ? dgate.snapshot?.system ?? null : null;
  const cpuPct = clampPct(sys?.cpu_pct ?? host?.cpuPct ?? null);
  const memPct = clampPct(sys?.mem_pct ?? host?.memPct ?? null);
  const memUsedGb = finiteOrNull(sys?.mem_used_gb) ?? finiteOrNull(host?.memUsedGb);
  const memTotalGb = finiteOrNull(sys?.mem_total_gb) ?? finiteOrNull(host?.memTotalGb);
  const activeRuns =
    finiteOrNull(host?.activeRuns) ?? (dgate?.available && dgate.snapshot ? dgate.snapshot.open_forks : 0);
  const activeRunsPct = Math.min(100, activeRuns > 0 ? Math.max(12, Math.round((activeRuns / 12) * 100)) : 0);
  const quotaCards = useMemo(() => flattenQuotaCards(quotas), [quotas]);

  return (
    <div className={cn("tactile-card flex flex-col justify-between gap-3 border border-border bg-card p-4 text-card-foreground", className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold text-foreground">시스템 · 프로바이더 쿼터</h3>
          {dgate?.available && (
            <span className="rounded border border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--pw-token-success-text)]">
              CONTROL PLANE LIVE
            </span>
          )}
          <Link to="/costs?tab=providers" className={cn("rounded-sm text-[11px] font-medium text-primary underline-offset-4 hover:underline", FOCUS_RING)}>
            쿼터 · 비용 상세
          </Link>
        </div>

        <div
          role="tablist"
          aria-label="텔레메트리 시간 범위"
          className="inline-flex items-center rounded-md border border-border bg-muted p-0.5"
        >
          {WINDOW_OPTIONS.map((opt) => {
            const selected = opt.value === activeWindow;
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onWindowChange(opt.value)}
                className={cn(
                  "rounded px-2.5 py-1 text-[11px] font-medium transition-colors tabular-nums",
                  FOCUS_RING,
                  selected
                    ? "bg-card text-foreground shadow-sm ring-1 ring-primary/40"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <div className={METRIC_CARD_CLASS}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">CPU</span>
            <span className="text-sm font-semibold tabular-nums text-foreground">
              {loading ? "—" : cpuPct !== null ? `${Math.round(cpuPct)}%` : "N/A"}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full transition-[width] duration-200", cpuPct !== null ? resourceBarColor(cpuPct) : "bg-muted-foreground/30")}
              style={{ width: `${cpuPct ?? 0}%` }}
            />
          </div>
          <p className="mt-1.5 truncate text-[10px] text-muted-foreground tabular-nums">
            {sys?.load_1m != null
              ? `Load ${Number(sys.load_1m).toFixed(2)}`
              : host?.loadAvg1m != null
                ? `Load ${host.loadAvg1m.toFixed(2)}`
                : "호스트 프로세서"}
          </p>
        </div>

        <div className={METRIC_CARD_CLASS}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">메모리</span>
            <span className="text-sm font-semibold tabular-nums text-foreground">
              {loading ? "—" : memPct !== null ? `${Math.round(memPct)}%` : "N/A"}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className={cn("h-full rounded-full transition-[width] duration-200", memPct !== null ? resourceBarColor(memPct) : "bg-muted-foreground/30")}
              style={{ width: `${memPct ?? 0}%` }}
            />
          </div>
          <p className="mt-1.5 truncate text-[10px] text-muted-foreground tabular-nums">
            {memUsedGb !== null && memTotalGb !== null ? `${memUsedGb.toFixed(1)} / ${memTotalGb.toFixed(1)} GB` : "시스템 메모리"}
          </p>
        </div>

        <div className={METRIC_CARD_CLASS}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">활성 실행</span>
            <span className="text-sm font-semibold tabular-nums text-foreground">{loading ? "—" : activeRuns}</span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${activeRunsPct}%` }} />
          </div>
          <p className="mt-1.5 truncate text-[10px] text-muted-foreground tabular-nums">
            {host?.activeAgents != null
              ? `활성 에이전트 ${host.activeAgents}`
              : dgate?.available && dgate.snapshot
                ? `열린 포크 ${dgate.snapshot.open_forks}`
                : "실시간 실행 세션"}
          </p>
        </div>
      </div>

      <div>
        {quotasLoading ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-[74px] animate-pulse rounded-md border border-border bg-muted/60" />
            ))}
          </div>
        ) : quotaCards.length === 0 ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-dashed border-border bg-muted/40 px-3 py-3 text-xs text-muted-foreground">
            <span>연결된 프로바이더 쿼터 창이 없습니다.</span>
            <Link to="/costs?tab=providers" className={cn("shrink-0 rounded-sm text-[11px] font-medium text-primary underline-offset-4 hover:underline", FOCUS_RING)}>
              프로바이더 보기
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {quotaCards.slice(0, 6).map((card) => {
              const pct = card.usedPercent;
              const filledDots = pct !== null ? Math.round((pct / 100) * DOT_SEGMENTS) : 0;
              return (
                <Link
                  key={card.key}
                  to={`/costs?tab=providers&provider=${encodeURIComponent(card.provider)}`}
                  aria-label={`${card.providerLabel} ${card.windowLabel} 프로바이더 쿼터 상세 보기`}
                  className={cn(
                    "tactile-card-interactive flex flex-col justify-between rounded-md border border-border bg-muted/45 px-3 py-2 text-inherit no-underline",
                    FOCUS_RING,
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-[11px] font-semibold text-foreground">{card.providerLabel}</p>
                      <p className="truncate text-[10px] text-muted-foreground">
                        {card.windowLabel} · {formatResetCountdown(card.resetsAt)}
                      </p>
                    </div>
                    <span
                      className={cn(
                        "text-right font-bold leading-none tabular-nums",
                        pct === null ? "min-w-0 max-w-[68%] truncate text-[11px]" : "shrink-0 text-base",
                        quotaTextColor(pct),
                      )}
                    >
                      {pct !== null ? `${Math.round(pct)}%` : card.valueLabel ?? "—"}
                    </span>
                  </div>

                  <div
                    className="mt-2.5 flex items-center gap-[2px]"
                    role="progressbar"
                    aria-valuenow={pct !== null ? Math.round(pct) : undefined}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={`${card.providerLabel} ${card.windowLabel} 사용률`}
                  >
                    {Array.from({ length: DOT_SEGMENTS }, (_, idx) => (
                      <span
                        key={idx}
                        className={cn(
                          "h-2 flex-1 rounded-[2px] transition-colors",
                          idx < filledDots && pct !== null ? quotaDotColor(pct) : "bg-[var(--pw-token-ring-track)]",
                        )}
                      />
                    ))}
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
