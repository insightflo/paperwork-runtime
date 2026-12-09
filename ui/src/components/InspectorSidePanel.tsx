import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "@/lib/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { api } from "../api/client";
import { heartbeatsApi, type LiveRunForIssue } from "../api/heartbeats";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { INSPECT_LIVE_RUN_EVENT, LiveRunLogToolbar, consumePendingInspectRun, filterLiveLogText, type LiveLogLevelFilter } from "./inspector/LiveRunLogToolbar";

export const INSPECTOR_TABS = [
  { id: "props", label: "속성" },
  { id: "live", label: "실시간 작업" },
  { id: "subagents", label: "서브에이전트" },
  { id: "queue", label: "대기/큐" },
] as const;
export type InspectorTabId = (typeof INSPECTOR_TABS)[number]["id"];

export const LIVE_LOG_HIGHLIGHT_CAP = 200_000;
export const LIVE_LOG_TOTAL_GUARD = 1_000_000;
export const TRUNCATION_GUARD_MESSAGE = "로그가 너무 커서 마지막 200,000자만 표시합니다 (UI 보호)";

export function capLiveLogText(content: string | null | undefined): { text: string; truncated: boolean } {
  if (!content) return { text: "", truncated: false };
  const bounded = content.length > LIVE_LOG_TOTAL_GUARD ? content.slice(-LIVE_LOG_TOTAL_GUARD) : content;
  if (bounded.length <= LIVE_LOG_HIGHLIGHT_CAP) return { text: bounded, truncated: false };
  return { text: bounded.slice(-LIVE_LOG_HIGHLIGHT_CAP), truncated: true };
}

export function resolveSelectedLiveRun(runs: readonly LiveRunForIssue[] | undefined, selectedRunId: string | null): LiveRunForIssue | null {
  if (!runs || runs.length === 0) return null;
  return (selectedRunId ? runs.find((run) => run.id === selectedRunId) : undefined) ?? runs[0] ?? null;
}

interface QueueItem {
  id: string; agentId?: string | null; status?: string | null;
  reason?: string | null; prompt?: string | null; payload?: { message?: string | null } | null;
}

export function normalizeQueuePayload(raw: unknown): QueueItem[] {
  const obj = raw as { items?: unknown[]; data?: unknown[] } | null;
  const list = Array.isArray(raw) ? raw : Array.isArray(obj?.items) ? obj.items : Array.isArray(obj?.data) ? obj.data : [];
  return list
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      id: String(item.id ?? ""),
      agentId: (item.agentId ?? item.agent_id ?? null) as string | null,
      status: (item.status ?? null) as string | null,
      reason: (item.reason ?? null) as string | null,
      prompt: (item.prompt ?? item.promptPreview ?? null) as string | null,
      payload: item.prompt || item.promptPreview ? null : ((item.payload ?? null) as QueueItem["payload"]),
    }))
    .filter((item) => item.id);
}

function ElapsedText({ startedAt }: { startedAt: string | null }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!startedAt) return;
    const id = setInterval(() => tick((v) => v + 1), 1000);
    return () => clearInterval(id);
  }, [startedAt]);
  if (!startedAt) return null;
  const sec = Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000));
  return <span className="font-mono text-[10px] tabular-nums text-muted-foreground">{sec}s</span>;
}

function LiveRunRow({ run, current }: { run: LiveRunForIssue; current?: boolean }) {
  return (
    <Link
      to={`/agents/${run.agentId}/runs/${run.id}`}
      className={cn(
        "flex items-center gap-2 border-l-2 border-l-transparent px-3 py-2 text-xs tabular-nums transition-colors no-underline text-inherit hover:bg-accent/50 dark:hover:bg-card",
        current && "border-lime-600 bg-accent/30 dark:border-l-[var(--pw-lime)] dark:bg-[var(--pw-lime-soft)]",
      )}
    >
      <span data-provider={run.adapterType} aria-hidden="true" className="size-2 shrink-0 animate-pulse rounded-full" style={{ backgroundColor: "var(--pw-token-provider-current)" }} />
      <span className="flex-1 min-w-0 truncate font-medium">{run.agentName}</span>
      <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground dark:text-[var(--pw-lime)]">{run.status}</span>
      <ElapsedText startedAt={run.startedAt} />
    </Link>
  );
}

function InspectorBody(props: {
  companyId: string | null; issueId?: string | null; tab: InspectorTabId;
  panelContent?: ReactNode; selectedRunId: string | null; onSelectRunId: (runId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [logSearch, setLogSearch] = useState("");
  const [logLevel, setLogLevel] = useState<LiveLogLevelFilter>("all");
  const [autoFollow, setAutoFollow] = useState(true);
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const liveQuery = useQuery({
    queryKey: props.companyId ? queryKeys.liveRuns(props.companyId) : ["live-runs", "none"],
    queryFn: () => heartbeatsApi.liveRunsForCompany(props.companyId!),
    enabled: Boolean(props.companyId) && (props.tab === "live" || props.tab === "subagents"),
    refetchInterval: (q) => ((q.state.data?.length ?? 0) > 0 ? 3_000 : false),
  });
  const liveRuns = liveQuery.data ?? [];
  const activeRun = useMemo(() => resolveSelectedLiveRun(liveRuns, props.selectedRunId), [liveRuns, props.selectedRunId]);
  const logQuery = useQuery({
    queryKey: ["inspector-run-log", activeRun?.id ?? "none"],
    queryFn: () => heartbeatsApi.log(activeRun!.id, 0, LIVE_LOG_HIGHLIGHT_CAP),
    enabled: props.tab === "live" && Boolean(activeRun),
    refetchInterval: 3_000,
  });
  const opsQuery = useQuery({
    queryKey: ["inspector-run-workspace-ops", activeRun?.id ?? "none"],
    queryFn: () => heartbeatsApi.workspaceOperations(activeRun!.id),
    enabled: props.tab === "live" && Boolean(activeRun),
    refetchInterval: 3_000,
  });
  const queueQuery = useQuery({
    queryKey: ["ops-console-queue", props.companyId ?? "none"],
    queryFn: () => api.get<unknown>(`/companies/${props.companyId}/ops-console/queue`),
    enabled: props.tab === "queue" && Boolean(props.companyId),
    refetchInterval: 10_000,
    retry: false,
  });
  const cappedLog = useMemo(() => capLiveLogText(logQuery.data?.content), [logQuery.data?.content]);
  const filteredLog = useMemo(() => filterLiveLogText(cappedLog.text, logSearch, logLevel), [cappedLog.text, logSearch, logLevel]);
  const queueItems = useMemo(() => normalizeQueuePayload(queueQuery.data), [queueQuery.data]);

  useEffect(() => {
    if (autoFollow && logPreRef.current) logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
  }, [autoFollow, filteredLog.text, activeRun?.id]);

  const handleLogScroll = () => {
    const el = logPreRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 24 && autoFollow) setAutoFollow(false);
  };
  const handleJumpToBottom = () => {
    if (logPreRef.current) logPreRef.current.scrollTop = logPreRef.current.scrollHeight;
  };

  if (props.tab === "props") {
    return props.panelContent
      ? <div className="p-3 tabular-nums">{props.panelContent}</div>
      : <div className="p-3"><p className="tactile-card dark:bg-card p-3 text-xs text-muted-foreground">이 페이지에는 속성 패널 콘텐츠가 없습니다.</p></div>;
  }

  if (props.tab === "live") {
    if (!activeRun) return <div className="p-3"><p className="tactile-card dark:bg-card p-3 text-xs text-muted-foreground">실행 중인 작업이 없습니다.</p></div>;
    const ops = opsQuery.data ?? [];
    const logDisplay = logQuery.isLoading
      ? "로그 불러오는 중…"
      : filteredLog.text || (filteredLog.isFiltered && cappedLog.text ? "일치하는 로그가 없습니다." : "(stdout 없음)");
    return (
      <div className="space-y-2.5 p-3 tabular-nums">
        <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
          <span className="flex min-w-0 items-center gap-2"><span className="pw-live-dot" aria-hidden="true" /><span className="truncate">현재 실행: {activeRun.agentName}</span></span>
          <span className="shrink-0 font-mono text-[10px] font-normal tabular-nums text-muted-foreground">{liveRuns.length > 1 ? `${liveRuns.length}개 활성 · ` : ""}{activeRun.id.slice(0, 8)}</span>
        </div>
        {liveRuns.length > 1 && (
          <div role="group" aria-label="실행 중인 작업 전환" className="flex flex-wrap gap-1">
            {liveRuns.map((run) => (
              <button
                key={run.id} type="button" data-run-id={run.id} aria-pressed={run.id === activeRun.id}
                aria-label={`실행 전환: ${run.agentName} (${run.id.slice(0, 8)})`}
                onClick={() => props.onSelectRunId(run.id)}
                className={cn(
                  "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors duration-150",
                  run.id === activeRun.id ? "border-primary/40 bg-primary/10 font-semibold text-primary" : "border-border bg-card text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span data-provider={run.adapterType} aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: "var(--pw-token-provider-current)" }} />
                <span className="truncate">{run.agentName}</span>
                <span className="font-mono text-[10px] tabular-nums opacity-75">{run.id.slice(0, 6)}</span>
              </button>
            ))}
          </div>
        )}
        <LiveRunLogToolbar
          searchQuery={logSearch} onSearchChange={setLogSearch} levelFilter={logLevel} onLevelFilterChange={setLogLevel}
          matchedLines={filteredLog.matchedLines} totalLines={filteredLog.totalLines} isFiltered={filteredLog.isFiltered}
          autoFollow={autoFollow} onAutoFollowChange={setAutoFollow} onJumpToBottom={handleJumpToBottom} copyText={filteredLog.text}
        />
        {cappedLog.truncated && <p className="text-[11px] font-medium text-amber-700 dark:text-[var(--pw-amber)]">{TRUNCATION_GUARD_MESSAGE}</p>}
        <pre ref={logPreRef} onScroll={handleLogScroll} className="tactile-card dark:bg-[var(--pw-canvas)] dark:text-secondary-foreground max-h-[50vh] overflow-y-auto overscroll-contain whitespace-pre-wrap break-all p-2 font-mono text-[11px] tabular-nums">{logDisplay}</pre>
        {ops.length > 0 && (
          <div className="tactile-card dark:bg-card space-y-1 p-2">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">파일 변경</div>
            {ops.slice(0, 8).map((op) => <div key={op.id} className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">{op.phase}: {op.command ?? op.cwd ?? op.id}</div>)}
          </div>
        )}
      </div>
    );
  }

  if (props.tab === "subagents") {
    const runs = liveRuns.filter((r) => !props.issueId || r.issueId === props.issueId || r.issueId == null);
    return runs.length === 0
      ? <div className="p-3"><p className="tactile-card dark:bg-card p-3 text-xs text-muted-foreground">활성 서브에이전트 실행이 없습니다.</p></div>
      : <div className="divide-y divide-border dark:divide-white/[0.06]">{runs.map((run) => <LiveRunRow key={run.id} run={run} current={run.id === activeRun?.id} />)}</div>;
  }

  if (queueQuery.isError) return <div className="p-3"><p className="tactile-card dark:bg-card p-3 text-xs text-muted-foreground">큐 엔드포인트에 연결할 수 없습니다 (백엔드 ops-console 미배포 시 정상).</p></div>;
  if (queueItems.length === 0) return <div className="p-3"><p className="tactile-card dark:bg-card p-3 text-xs text-muted-foreground">대기 중인 큐 항목이 없습니다.</p></div>;
  return (
    <div className="divide-y divide-border dark:divide-white/[0.06]">
      {queueItems.map((item) => (
        <div key={item.id} className="flex items-center gap-2 px-3 py-2 text-xs tabular-nums transition-colors hover:bg-accent/40 dark:hover:bg-card">
          <span className="flex-1 min-w-0 truncate">{item.payload?.message ?? item.prompt ?? item.reason ?? item.id}</span>
          <span className="shrink-0 font-mono text-[10px] uppercase tracking-wide text-muted-foreground dark:text-[var(--pw-amber)]">{item.status ?? "queued"}</span>
          <Button
            type="button" variant="ghost" size="sm" className="h-6 px-2 text-[11px] text-destructive"
            onClick={async () => {
              try {
                await api.post(`/companies/${props.companyId}/ops-console/queue/${item.id}/cancel`, {});
                queryClient.invalidateQueries({ queryKey: ["ops-console-queue", props.companyId] });
              } catch { /* Keep item visible if cancel fails. */ }
            }}
          >취소</Button>
        </div>
      ))}
    </div>
  );
}

export function InspectorSidePanel(props: {
  companyId: string | null; issueId?: string | null; panelContent?: ReactNode; onClose?: () => void;
}) {
  const initialInspectRunId = useMemo(() => consumePendingInspectRun(), []);
  const [tab, setTab] = useState<InspectorTabId>(initialInspectRunId ? "live" : props.panelContent ? "props" : "live");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialInspectRunId);
  const prevPanelContentRef = useRef<ReactNode>(props.panelContent);
  useEffect(() => {
    if (props.panelContent && props.panelContent !== prevPanelContentRef.current) setTab("props");
    prevPanelContentRef.current = props.panelContent;
  }, [props.panelContent]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onInspect = (event: Event) => {
      const runId = (event as CustomEvent<{ runId?: string }>).detail?.runId;
      if (!runId) return;
      event.preventDefault();
      setSelectedRunId(runId);
      setTab("live");
    };
    window.addEventListener(INSPECT_LIVE_RUN_EVENT, onInspect);
    return () => window.removeEventListener(INSPECT_LIVE_RUN_EVENT, onInspect);
  }, []);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground tabular-nums" style={{ width: "var(--pw-token-inspector-width)" }}>
      <div className="flex shrink-0 items-center justify-between border-b border-border/80 bg-background/80 px-2 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.7)] dark:border-white/[0.065] dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]">
        <div className="flex items-center gap-1">
          {INSPECTOR_TABS.map((t) => (
            <button
              key={t.id} type="button" onClick={() => setTab(t.id)} aria-pressed={tab === t.id}
              className={cn(
                "rounded-md border px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-wide transition-colors",
                tab === t.id
                  ? "border-blue-500/30 bg-blue-500/10 text-blue-700 shadow-[inset_0_1px_0_rgba(255,255,255,0.55)] dark:border-[var(--pw-cobalt)]/30 dark:bg-[var(--pw-cobalt-soft)] dark:text-[var(--pw-cobalt)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                  : "border-transparent text-muted-foreground hover:border-border hover:text-foreground dark:text-muted-foreground dark:hover:border-white/[0.08] dark:hover:text-foreground",
              )}
            >{t.label}</button>
          ))}
        </div>
        {props.onClose && (
          <Button type="button" variant="ghost" size="icon-xs" onClick={props.onClose} aria-label="인스펙터 닫기" className="text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:bg-white/[0.06] dark:hover:text-foreground">
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
      <ScrollArea className="flex-1 min-h-0">
        <InspectorBody companyId={props.companyId} issueId={props.issueId} tab={tab} panelContent={props.panelContent} selectedRunId={selectedRunId} onSelectRunId={setSelectedRunId} />
      </ScrollArea>
    </div>
  );
}
