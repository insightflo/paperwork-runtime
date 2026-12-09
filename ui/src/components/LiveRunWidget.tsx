import { useEffect, useMemo, useState } from "react";
import { Link } from "@/lib/router";
import { useQueryClient } from "@tanstack/react-query";
import { heartbeatsApi, type ActiveRunForIssue, type LiveRunForIssue } from "../api/heartbeats";
import { queryKeys } from "../lib/queryKeys";
import { cn, formatDateTime } from "../lib/utils";
import { ExternalLink, PanelRightOpen, Square } from "lucide-react";
import { Identity } from "./Identity";
import { StatusBadge } from "./StatusBadge";
import { requestInspectLiveRun } from "./inspector/LiveRunLogToolbar";
import { RunTranscriptView } from "./transcript/RunTranscriptView";
import { useLiveRunTranscripts } from "./transcript/useLiveRunTranscripts";
import type { TranscriptEntry } from "../adapters/types";

interface LiveRunWidgetProps {
  issueId: string;
  companyId?: string | null;
  liveRuns: readonly LiveRunForIssue[] | undefined;
  activeRun: ActiveRunForIssue | null | undefined;
  onInspectRun?: (run: LiveRunForIssue) => void;
}

const META_CHIP_CLASS =
  "inline-flex items-center rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] tabular-nums text-muted-foreground transition-[border-color,color,background-color] duration-150";

function toIsoString(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.toISOString();
}

export function isRunActive(status: string): boolean {
  return status === "queued" || status === "running";
}

export function anyRunActive(runs: readonly { status: string }[] | undefined): boolean {
  return (runs ?? []).some((run) => isRunActive(run.status));
}

export function issueHasActiveRun(
  liveRuns: readonly { status: string }[] | undefined,
  activeRun: { status: string } | null | undefined,
): boolean {
  return anyRunActive(liveRuns) || (activeRun ? isRunActive(activeRun.status) : false);
}

function formatElapsed(startIso: string | null | undefined, endIso: string | null | undefined, nowMs: number): string | null {
  if (!startIso) return null;
  const startMs = new Date(startIso).getTime();
  if (!Number.isFinite(startMs)) return null;
  const targetMs = endIso ? new Date(endIso).getTime() : nowMs;
  const sec = Math.max(0, Math.round((targetMs - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function summarizeLiveSteps(entries: readonly TranscriptEntry[]) {
  let tools = 0;
  let thinking = 0;
  let errors = 0;
  for (const entry of entries) {
    if (entry.kind === "tool_call") tools += 1;
    else if (entry.kind === "thinking") thinking += 1;
    else if (entry.kind === "stderr" || ((entry.kind === "tool_result" || entry.kind === "result") && entry.isError)) {
      errors += 1;
    }
  }
  return { tools, thinking, errors };
}

export function LiveRunWidget({ issueId, companyId, liveRuns, activeRun, onInspectRun }: LiveRunWidgetProps) {
  const queryClient = useQueryClient();
  const [cancellingRunIds, setCancellingRunIds] = useState(new Set<string>());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const runs = useMemo(() => {
    const deduped = new Map<string, LiveRunForIssue>();
    for (const run of liveRuns ?? []) deduped.set(run.id, run);
    if (activeRun) {
      deduped.set(activeRun.id, {
        id: activeRun.id,
        status: activeRun.status,
        invocationSource: activeRun.invocationSource,
        triggerDetail: activeRun.triggerDetail,
        startedAt: toIsoString(activeRun.startedAt),
        finishedAt: toIsoString(activeRun.finishedAt),
        createdAt: toIsoString(activeRun.createdAt) ?? new Date().toISOString(),
        agentId: activeRun.agentId,
        agentName: activeRun.agentName,
        adapterType: activeRun.adapterType,
        issueId,
      });
    }
    return [...deduped.values()].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }, [activeRun, issueId, liveRuns]);

  const hasActiveRuns = useMemo(() => runs.some((run) => isRunActive(run.status)), [runs]);
  useEffect(() => {
    if (!hasActiveRuns) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasActiveRuns]);

  const { transcriptByRun, hasOutputForRun } = useLiveRunTranscripts({ runs, companyId });

  const handleCancelRun = async (runId: string) => {
    setCancellingRunIds((prev) => new Set(prev).add(runId));
    try {
      await heartbeatsApi.cancel(runId);
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(issueId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(issueId) });
    } finally {
      setCancellingRunIds((prev) => {
        const next = new Set(prev);
        next.delete(runId);
        return next;
      });
    }
  };

  if (runs.length === 0) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-[0_1px_2px_rgba(15,23,42,0.04)] tabular-nums">
      <div className="border-b border-border bg-muted/40 px-4 py-3">
        <div className="flex items-center gap-2 text-[10.5px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              hasActiveRuns
                ? "bg-cyan-500 shadow-[0_0_8px_rgba(6,182,212,0.45)] motion-safe:animate-pulse dark:bg-cyan-400 dark:shadow-[0_0_9px_rgba(34,211,238,0.55)]"
                : "bg-muted-foreground",
            )}
          />
          <span>Live Runs</span>
          {hasActiveRuns && (
            <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-px font-mono text-[9.5px] font-semibold tracking-normal text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/10 dark:text-cyan-300">
              LIVE
            </span>
          )}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Streamed with the same transcript UI used on the full run detail page.
        </div>
      </div>

      <div className="divide-y divide-border">
        {runs.map((run) => {
          const isActive = isRunActive(run.status);
          const transcript = transcriptByRun.get(run.id) ?? [];
          const elapsed = formatElapsed(run.startedAt, run.finishedAt, nowMs);
          const stepCounts = summarizeLiveSteps(transcript);
          const hasSteps = stepCounts.tools > 0 || stepCounts.thinking > 0 || stepCounts.errors > 0;
          return (
            <section key={run.id} className="px-4 py-3">
              <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <Link to={`/agents/${run.agentId}`} className="inline-flex transition-colors hover:text-cyan-700 dark:hover:text-cyan-300">
                    <Identity name={run.agentName} size="sm" />
                  </Link>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Link
                      to={`/agents/${run.agentId}/runs/${run.id}`}
                      className={cn(
                        META_CHIP_CLASS,
                        "text-cyan-700 hover:border-cyan-500/50 hover:bg-cyan-500/10 hover:text-cyan-800 dark:text-cyan-300 dark:hover:border-cyan-400/45 dark:hover:bg-cyan-400/10 dark:hover:text-cyan-200",
                      )}
                    >
                      {run.id.slice(0, 8)}
                    </Link>
                    <StatusBadge status={run.status} />
                    <span
                      data-provider={run.adapterType}
                      className={cn(META_CHIP_CLASS, "gap-1 px-2 py-0.5")}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: "var(--pw-token-provider-current)" }}
                      />
                      <span>{run.adapterType}</span>
                    </span>
                    {elapsed && (
                      <span className={cn(
                        "font-mono text-[11px] font-semibold tabular-nums",
                        isActive ? "text-cyan-700 dark:text-cyan-300" : "text-emerald-700 dark:text-emerald-300",
                      )}>
                        {elapsed}
                      </span>
                    )}
                    <span className="tabular-nums">{formatDateTime(run.startedAt ?? run.createdAt)}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {isActive && (
                    <button
                      type="button"
                      onClick={() => handleCancelRun(run.id)}
                      disabled={cancellingRunIds.has(run.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-red-700 transition-[border-color,background-color,color,transform,opacity] duration-150 hover:border-red-500/50 hover:bg-red-500/15 active:scale-[0.96] disabled:opacity-50 dark:border-red-400/30 dark:bg-red-400/10 dark:text-red-300 dark:hover:border-red-400/50 dark:hover:bg-red-400/15"
                    >
                      <Square className="size-2.5" fill="currentColor" aria-hidden="true" />
                      {cancellingRunIds.has(run.id) ? "Stopping…" : "Stop"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onInspectRun?.(run);
                      requestInspectLiveRun(run.id);
                    }}
                    aria-label={`Inspect ${run.agentName} run ${run.id.slice(0, 8)}`}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-[11px] font-semibold text-foreground transition-[border-color,background-color,color,transform] duration-150 hover:border-primary/40 hover:bg-primary/10 hover:text-primary active:scale-[0.96]"
                  >
                    <PanelRightOpen className="size-3" aria-hidden="true" />
                    Inspect
                  </button>
                  <Link
                    to={`/agents/${run.agentId}/runs/${run.id}`}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-[11px] font-semibold text-cyan-700 transition-[border-color,background-color,color,transform] duration-150 hover:border-cyan-500/50 hover:bg-cyan-500/10 hover:text-cyan-800 active:scale-[0.96] dark:text-cyan-300 dark:hover:border-cyan-400/45 dark:hover:bg-cyan-400/10 dark:hover:text-cyan-200"
                  >
                    Open run
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </Link>
                </div>
              </div>

              {hasSteps && (
                <div className="mb-2 inline-flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span>{stepCounts.tools} tools</span>
                  <span aria-hidden="true">·</span>
                  <span>{stepCounts.thinking} thoughts</span>
                  {stepCounts.errors > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-red-600 dark:text-red-300">{stepCounts.errors} errors</span>
                    </>
                  )}
                </div>
              )}

              <div className="max-h-[320px] overflow-y-auto rounded-lg border border-border bg-muted/40 p-2">
                <RunTranscriptView
                  entries={transcript}
                  density="compact"
                  limit={8}
                  streaming={isActive}
                  collapseStdout
                  emptyMessage={hasOutputForRun(run.id) ? "Waiting for transcript parsing..." : "Waiting for run output..."}
                />
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
