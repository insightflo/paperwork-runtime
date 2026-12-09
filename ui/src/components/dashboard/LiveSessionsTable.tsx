import { useContext, useMemo, useState, type MouseEvent } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { Link } from "@/lib/router";
import type { DashboardLiveSession } from "@/api/dashboard";
import { heartbeatsApi } from "@/api/heartbeats";
import { CompanyContext } from "@/context/CompanyContext";
import { useOptionalToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn, formatCents } from "@/lib/utils";
import { ExternalLink, Search, Square, X } from "lucide-react";

export type LiveSessionRow = DashboardLiveSession & {
  issueTitle?: string | null;
  recentTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  tokensPerHour?: number | null;
  finishedAt?: string | null;
};

export interface LiveSessionsTableProps {
  sessions: LiveSessionRow[];
  loading?: boolean;
  className?: string;
  canWrite?: boolean;
  onCancelRun?: (runId: string) => Promise<void> | void;
}

type StatusFilter = "all" | "active" | "idle";
type SortKey = "recent" | "total" | "burn" | "latest";

const ACTIVE_STATUSES = new Set(["running", "queued", "in_progress", "active"]);
const RUNNING_STATUSES = new Set(["running", "in_progress"]);
const FAILED_STATUSES = new Set(["failed", "timed_out", "error"]);
const DONE_STATUSES = new Set(["succeeded", "completed", "done", "active"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "skipped"]);
const PAUSED_STATUSES = new Set(["paused", "pending", "queued"]);

const PROVIDER_DOT_CLASSES: Record<string, string> = {
  claude: "bg-amber-500", anthropic: "bg-amber-500", codex: "bg-emerald-500", openai: "bg-emerald-500",
  gemini: "bg-sky-500", google: "bg-sky-500", pi: "bg-violet-500", hermes: "bg-cyan-500", commandcode: "bg-emerald-500",
};
const DEFAULT_PROVIDER_DOT_CLASS = "bg-slate-400";

const isSessionActive = (status: string) => ACTIVE_STATUSES.has(status.toLowerCase());
const stopNav = (e: MouseEvent<HTMLElement>) => { e.preventDefault(); e.stopPropagation(); };

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(value));
}

function formatDuration(elapsedSec?: number | null, startedAt?: string | null): string {
  let sec = typeof elapsedSec === "number" && Number.isFinite(elapsedSec) ? Math.max(0, Math.floor(elapsedSec)) : null;
  if (sec === null && startedAt) {
    const startMs = new Date(startedAt).getTime();
    if (Number.isFinite(startMs)) sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  }
  if (sec === null) return "—";
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}분 ${sec % 60}초`;
  const hr = Math.floor(min / 60);
  return hr < 24 ? `${hr}시간 ${String(min % 60).padStart(2, "0")}분` : `${Math.floor(hr / 24)}일 ${hr % 24}시간`;
}

function shortModelName(model?: string | null): string {
  if (!model) return "모델 미지정";
  const parts = model.split("/");
  return parts[parts.length - 1] || model;
}

function providerDotClass(adapterType?: string | null, model?: string | null): string {
  const hay = `${adapterType ?? ""} ${model ?? ""}`.toLowerCase();
  for (const [key, dotClass] of Object.entries(PROVIDER_DOT_CLASSES)) {
    if (hay.includes(key)) return dotClass;
  }
  return DEFAULT_PROVIDER_DOT_CLASS;
}

function adapterLabel(adapterType?: string | null): string {
  return adapterType ? adapterType.replace(/_local$/i, "").replace(/-/g, " ") : "agent";
}

function computeBurnRate(session: LiveSessionRow): number {
  if (typeof session.tokensPerHour === "number" && Number.isFinite(session.tokensPerHour)) {
    return Math.max(0, Math.round(session.tokensPerHour));
  }
  const tokens = Math.max(0, session.recentTokens ?? session.tokens ?? 0);
  if (tokens <= 0) return 0;
  let elapsed = typeof session.elapsedSec === "number" && Number.isFinite(session.elapsedSec) ? session.elapsedSec : null;
  if (elapsed === null && session.startedAt) {
    const ms = Date.now() - new Date(session.startedAt).getTime();
    if (Number.isFinite(ms) && ms > 0) elapsed = ms / 1000;
  }
  return !elapsed || elapsed < 10 ? tokens : Math.round((tokens / elapsed) * 3600);
}

const burnArcColor = (ratio: number) =>
  ratio >= 0.85 ? "var(--pw-crimson)" : ratio >= 0.6 ? "var(--pw-amber)" : ratio >= 0.25 ? "var(--pw-cobalt)" : "var(--pw-emerald)";

function MiniBurnGauge({ rate, maxRate }: { rate: number; maxRate: number }) {
  const ratio = rate > 0 && maxRate > 0 ? Math.min(1, Math.max(0.08, rate / maxRate)) : 0;
  const arcLen = Math.PI * 10;
  return (
    <svg width={28} height={16} viewBox="0 0 28 16" className="shrink-0 overflow-visible" aria-hidden="true">
      <path d="M 4 13 A 10 10 0 0 1 24 13" fill="none" className="stroke-muted-foreground/20" strokeWidth={2.6} strokeLinecap="round" />
      {ratio > 0 && (
        <path d="M 4 13 A 10 10 0 0 1 24 13" fill="none" stroke={burnArcColor(ratio)} strokeWidth={2.6} strokeLinecap="round" strokeDasharray={arcLen} strokeDashoffset={arcLen * (1 - ratio)} />
      )}
    </svg>
  );
}

function StatusPill({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  const meta = RUNNING_STATUSES.has(normalized)
    ? { cls: "border-cyan-500/35 bg-cyan-500/10 text-cyan-600 dark:text-cyan-400", dot: "bg-cyan-500", label: "작업 중", pulse: true }
    : FAILED_STATUSES.has(normalized)
      ? { cls: "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-400", dot: "bg-rose-500", label: "실패", pulse: false }
      : DONE_STATUSES.has(normalized)
        ? { cls: "border-emerald-500/35 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400", dot: "bg-emerald-500", label: normalized === "active" ? "활성" : "완료", pulse: false }
        : CANCELLED_STATUSES.has(normalized)
          ? { cls: "border-border bg-muted text-muted-foreground", dot: "bg-slate-400", label: normalized === "skipped" ? "건너뜀" : "취소됨", pulse: false }
          : PAUSED_STATUSES.has(normalized)
            ? { cls: "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-400", dot: "bg-amber-500", label: normalized === "paused" ? "일시정지" : "대기", pulse: false }
            : { cls: "border-border bg-muted text-muted-foreground", dot: "bg-muted-foreground/50", label: "대기", pulse: false };

  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold", meta.cls)}>
      <span className="relative flex size-1.5" aria-hidden="true">
        {meta.pulse && <span className={cn("absolute inline-flex size-full motion-safe:animate-ping rounded-full opacity-75", meta.dot)} />}
        <span className={cn("relative inline-flex size-1.5 rounded-full", meta.dot)} />
      </span>
      {meta.label}
    </span>
  );
}

const CARD_SHELL =
  "tactile-card border rounded-[12px] border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_6px_24px_-10px_rgba(0,0,0,0.65)]";
const SELECT_CLASS =
  "h-7 rounded-md border border-border bg-card px-2 text-[11px] text-foreground outline-none transition-colors hover:border-foreground/20 focus:border-[var(--pw-cobalt)] focus:ring-2 focus:ring-[var(--pw-cobalt)]/15";
const ACTION_ICON_BTN =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const CANCEL_ICON_BTN =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 text-destructive transition-colors hover:bg-destructive/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const CONFIRM_BTN =
  "inline-flex h-6 cursor-pointer items-center rounded-md bg-destructive px-2 text-[10px] font-semibold text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";

export function LiveSessionsTable({
  sessions,
  loading = false,
  className,
  canWrite: canWriteProp,
  onCancelRun,
}: LiveSessionsTableProps) {
  const companyCtx = useContext(CompanyContext);
  const queryClient = useContext(QueryClientContext);
  const toast = useOptionalToast();
  const canWrite = canWriteProp ?? companyCtx?.canWrite ?? false;
  const companyId = companyCtx?.selectedCompanyId ?? null;

  const [search, setSearch] = useState("");
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sortBy, setSortBy] = useState<SortKey>("recent");
  const [confirmCancelRunId, setConfirmCancelRunId] = useState<string | null>(null);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const { activeCount, idleCount } = useMemo(() => {
    const active = sessions.filter((s) => isSessionActive(s.status)).length;
    return { activeCount: active, idleCount: Math.max(0, sessions.length - active) };
  }, [sessions]);

  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) if (s.model) set.add(s.model);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [sessions]);

  const enriched = useMemo(
    () =>
      sessions.map((s) => {
        const startedMs = s.startedAt ? new Date(s.startedAt).getTime() : 0;
        return {
          raw: s,
          recentTokens: Math.max(0, s.recentTokens ?? s.tokens ?? 0),
          totalTokens: Math.max(0, s.totalTokens ?? s.tokens ?? 0),
          outputTokens: typeof s.outputTokens === "number" && Number.isFinite(s.outputTokens) ? s.outputTokens : null,
          burnRate: computeBurnRate(s),
          startedMs: Number.isFinite(startedMs) ? startedMs : 0,
          active: isSessionActive(s.status),
        };
      }),
    [sessions],
  );

  const maxBurnRate = useMemo(() => enriched.reduce((max, row) => Math.max(max, row.burnRate), 0), [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched
      .filter((row) => {
        if (statusFilter === "active" && !row.active) return false;
        if (statusFilter === "idle" && row.active) return false;
        if (modelFilter !== "all" && row.raw.model !== modelFilter) return false;
        if (q) {
          const hay = [row.raw.agentName, row.raw.projectName, row.raw.issueIdentifier, row.raw.issueTitle, row.raw.model, row.raw.adapterType, row.raw.runId]
            .filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "recent") return b.recentTokens !== a.recentTokens ? b.recentTokens - a.recentTokens : Number(b.active) - Number(a.active);
        if (sortBy === "total") return b.totalTokens !== a.totalTokens ? b.totalTokens - a.totalTokens : Number(b.active) - Number(a.active);
        if (sortBy === "burn") return b.burnRate !== a.burnRate ? b.burnRate - a.burnRate : Number(b.active) - Number(a.active);
        return b.startedMs - a.startedMs;
      });
  }, [enriched, search, statusFilter, modelFilter, sortBy]);

  const handleCancelRun = async (session: LiveSessionRow) => {
    if (!canWrite) return;
    setCancelError(null);
    setCancellingRunId(session.runId);
    try {
      if (onCancelRun) await onCancelRun(session.runId);
      else await heartbeatsApi.cancel(session.runId);
      setConfirmCancelRunId(null);
      if (queryClient && companyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(companyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.liveRuns(companyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(companyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.runDetail(session.runId) });
      }
      toast?.pushToast({ title: `${session.agentName} 실행 중단 요청됨`, tone: "success" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "실행 중단에 실패했습니다.";
      setCancelError(msg);
      toast?.pushToast({ title: "실행 중단 실패", body: msg, tone: "error" });
    } finally {
      setCancellingRunId(null);
    }
  };

  if (loading) {
    return (
      <div className={cn(CARD_SHELL, "p-4", className)} aria-busy="true" aria-label="실행 중인 세션 로딩 중">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="h-4 w-36 animate-pulse rounded bg-muted" />
          <div className="h-7 w-64 animate-pulse rounded bg-muted" />
        </div>
        <div className="space-y-2">
          {[0, 1, 2, 3].map((idx) => <div key={idx} className="h-11 w-full animate-pulse rounded-md border border-border bg-muted" />)}
        </div>
      </div>
    );
  }

  return (
    <div className={cn(CARD_SHELL, "flex flex-col", className)}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-muted/60 px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-semibold tracking-tight text-foreground">실행 중인 세션</h3>
          <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-[10px] font-semibold text-foreground tabular-nums">
            {sessions.length}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-500/35 bg-cyan-500/10 px-2 py-0.5 text-[10px] font-medium text-cyan-600 dark:text-cyan-400 tabular-nums">
            <span className="relative flex size-1.5" aria-hidden="true">
              {activeCount > 0 && <span className="absolute inline-flex size-full motion-safe:animate-ping rounded-full bg-cyan-500 opacity-75" />}
              <span className="relative inline-flex size-1.5 rounded-full bg-cyan-600 dark:bg-cyan-500" />
            </span>
            작업 중 {activeCount}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] text-muted-foreground tabular-nums">
            대기 중 {idleCount}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="에이전트, 프로젝트, 이슈, 모델 검색"
              aria-label="에이전트, 프로젝트, 이슈, 모델 검색"
              className="h-7 w-52 rounded-md border border-border bg-card pl-7 pr-2 text-[11px] text-foreground placeholder:text-muted-foreground/75 outline-none transition-colors focus:border-[var(--pw-cobalt)] focus:ring-2 focus:ring-[var(--pw-cobalt)]/15"
            />
          </div>
          <select aria-label="모델 필터" value={modelFilter} onChange={(e) => setModelFilter(e.target.value)} className={SELECT_CLASS}>
            <option value="all">모든 모델</option>
            {modelOptions.map((m) => <option key={m} value={m}>{shortModelName(m)}</option>)}
          </select>
          <select aria-label="상태 필터" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)} className={SELECT_CLASS}>
            <option value="all">모든 상태</option>
            <option value="active">작업 중</option>
            <option value="idle">완료·대기</option>
          </select>
          <select aria-label="정렬 기준" value={sortBy} onChange={(e) => setSortBy(e.target.value as SortKey)} className={SELECT_CLASS}>
            <option value="recent">최근 토큰순</option>
            <option value="total">전체 누적순</option>
            <option value="burn">소진 속도순</option>
            <option value="latest">최신순</option>
          </select>
        </div>
      </div>

      {cancelError && (
        <div role="alert" className="flex items-center justify-between gap-2 border-b border-destructive/25 bg-destructive/10 px-4 py-2 text-xs text-destructive">
          <span>{cancelError}</span>
          <button type="button" aria-label="오류 메시지 닫기" onClick={(e) => { stopNav(e); setCancelError(null); }} className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-destructive hover:bg-destructive/15">
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1 px-4 py-10 text-center text-xs text-muted-foreground">
          <p className="font-medium text-foreground/80">
            {sessions.length === 0 ? "활성 또는 최근 실행 세션이 없습니다." : "검색·필터 조건에 맞는 세션이 없습니다."}
          </p>
          <p className="text-[11px] text-muted-foreground/80">
            {sessions.length === 0
              ? "에이전트가 작업을 시작하면 토큰 소비와 소진 속도가 실시간으로 표시됩니다."
              : "필터를 초기화하거나 다른 키워드로 검색해 보세요."}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-border bg-muted text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-2">상태</th>
                <th className="px-3 py-2">실행 위치 · 프로젝트 / 이슈</th>
                <th className="px-3 py-2">AI 도구 · 모델</th>
                <th className="px-3 py-2 text-right">최근 윈도우</th>
                <th className="px-3 py-2 text-right">누적 토큰</th>
                <th className="px-3 py-2 text-right">소진 속도</th>
                <th className="px-3 py-2 text-right">경과 시간</th>
                <th className="px-4 py-2 text-right">작업</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {filtered.map(({ raw, recentTokens, totalTokens, outputTokens, burnRate, active }) => {
                const targetHref = raw.issueId ? `/issues/${raw.issueIdentifier ?? raw.issueId}` : `/agents/${raw.agentId}/runs/${raw.runId}`;
                const runDetailHref = `/agents/${raw.agentId}/runs/${raw.runId}`;
                const dotClass = providerDotClass(raw.adapterType, raw.model);
                const costCents = typeof raw.costCents === "number" && Number.isFinite(raw.costCents) ? raw.costCents : 0;
                const canCancel = canWrite && active;
                const isConfirming = confirmCancelRunId === raw.runId;
                const isCancelling = cancellingRunId === raw.runId;

                return (
                  <tr key={raw.runId} data-session-row={raw.runId} className="transition-colors hover:bg-muted">
                    <td className="whitespace-nowrap px-4 py-2.5"><StatusPill status={raw.status} /></td>
                    <td className="max-w-[20rem] px-3 py-2.5">
                      <Link to={targetHref} className="group block min-w-0 no-underline text-inherit">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {raw.issueIdentifier && (
                            <span className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] font-semibold text-foreground">
                              {raw.issueIdentifier}
                            </span>
                          )}
                          <span className="truncate font-medium text-foreground transition-colors group-hover:text-[var(--pw-cobalt)]">
                            {raw.issueTitle ?? raw.agentName}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 truncate text-[10px] text-muted-foreground">
                          <span className="truncate">{raw.agentName}</span>
                          {raw.projectName && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="truncate text-foreground/75">{raw.projectName}</span>
                            </>
                          )}
                        </div>
                      </Link>
                    </td>
                    <td className="max-w-[14rem] px-3 py-2.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className={cn("size-2 shrink-0 rounded-full", dotClass)} aria-hidden="true" />
                        <span className="truncate font-medium text-foreground">{adapterLabel(raw.adapterType)}</span>
                      </div>
                      <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground" title={raw.model ?? undefined}>
                        {shortModelName(raw.model)}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <p className="font-mono font-semibold text-foreground">{formatCompactTokens(recentTokens)}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                        {outputTokens !== null ? `출력 ${formatCompactTokens(outputTokens)}` : "윈도우 합계"}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <p className="font-mono font-semibold text-foreground">{formatCompactTokens(totalTokens)}</p>
                      <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">{costCents > 0 ? formatCents(costCents) : "$0.00"}</p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        <MiniBurnGauge rate={burnRate} maxRate={maxBurnRate} />
                        <div className="text-right">
                          <p className="font-mono font-semibold text-foreground">{formatCompactTokens(burnRate)}</p>
                          <p className="text-[9.5px] text-muted-foreground">tokens/시간</p>
                        </div>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] text-muted-foreground">
                      {formatDuration(raw.elapsedSec, raw.startedAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-right">
                      <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                        <Link
                          to={runDetailHref}
                          aria-label={`실행 상세 열기: ${raw.agentName} (${raw.runId.slice(0, 8)})`}
                          title="실행 상세 열기"
                          onClick={(e) => e.stopPropagation()}
                          className={ACTION_ICON_BTN}
                        >
                          <ExternalLink className="size-3" aria-hidden="true" />
                        </Link>
                        {canCancel && !isConfirming && (
                          <button
                            type="button"
                            aria-label={`실행 취소: ${raw.agentName}`}
                            title="실행 취소"
                            disabled={isCancelling}
                            onClick={(e) => { stopNav(e); if (!canWrite) return; setCancelError(null); setConfirmCancelRunId(raw.runId); }}
                            className={CANCEL_ICON_BTN}
                          >
                            <Square className="size-3" aria-hidden="true" />
                          </button>
                        )}
                        {canCancel && isConfirming && (
                          <span
                            role="group"
                            aria-label={`${raw.agentName} 실행 취소 확인`}
                            onClick={stopNav}
                            onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setConfirmCancelRunId(null); } }}
                            className="inline-flex items-center gap-1"
                          >
                            <button
                              type="button"
                              aria-label={`실행 취소 확정: ${raw.agentName}`}
                              disabled={isCancelling}
                              onClick={(e) => { stopNav(e); void handleCancelRun(raw); }}
                              className={CONFIRM_BTN}
                            >
                              {isCancelling ? "중단 중…" : "중단 확인"}
                            </button>
                            <button
                              type="button"
                              aria-label={`실행 취소 닫기: ${raw.agentName}`}
                              disabled={isCancelling}
                              onClick={(e) => { stopNav(e); setConfirmCancelRunId(null); }}
                              className={ACTION_ICON_BTN}
                            >
                              <X className="size-3" aria-hidden="true" />
                            </button>
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
