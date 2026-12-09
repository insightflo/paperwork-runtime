import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronLeft, ChevronRight, Copy, RotateCcw } from "lucide-react";
import type { HeartbeatRun, HeartbeatRunCursor, HeartbeatRunSummary } from "@paperwork/shared";
import { agentsApi } from "../../api/agents";
import { heartbeatsApi } from "../../api/heartbeats";
import { queryKeys } from "../../lib/queryKeys";
import { relativeTime, formatTokens } from "../../lib/utils";
import { useOptionalToast } from "../../context/ToastContext";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "../StatusBadge";
import { ScrollToBottom } from "../ScrollToBottom";
import { ErrorReferenceChip } from "../ErrorReferenceChip";
import { TraceWaterfall } from "../TraceWaterfall";
import { AgentRunsTab } from "./AgentRunsTab";
import { LogViewer } from "./LogViewer";
import { RunSessionAndIssues } from "./RunSessionAndIssues";
import { runMetrics } from "../../pages/agent-detail-view-helpers";
import { resolveRunCostPricing, RunCostValue } from "../RunCostValue";
import { asNonEmptyString, asRecord, redactRunOutputText } from "../../pages/agent-detail-redaction";

const RUN_DETAIL_PANEL_CLASS = "tactile-card overflow-hidden rounded-xl border border-border bg-card shadow-xs";
const EYEBROW_CLASS = "text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground";
const NAV_BTN_CLASS =
  "inline-flex size-6 items-center justify-center rounded-md border border-border bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40";

function buildWakePayload(contextSnapshot: unknown, resumeRunId?: string): Record<string, unknown> {
  const payload: Record<string, unknown> = resumeRunId ? { resumeFromRunId: resumeRunId } : {};
  const context = asRecord(contextSnapshot);
  if (!context) return payload;
  const issueId = asNonEmptyString(context.issueId);
  const taskId = asNonEmptyString(context.taskId);
  const taskKey = asNonEmptyString(context.taskKey);
  if (issueId) payload.issueId = issueId;
  if (taskId) payload.taskId = taskId;
  if (taskKey) payload.taskKey = taskKey;
  if (resumeRunId) {
    const commentId = asNonEmptyString(context.wakeCommentId) ?? asNonEmptyString(context.commentId);
    if (commentId) payload.commentId = commentId;
  }
  return payload;
}

export function RunsTab(props: {
  initialRuns: HeartbeatRunSummary[]; nextCursor: HeartbeatRunCursor | null; companyId: string;
  agentId: string; agentRouteId: string; selectedRunId: string | null; adapterType: string;
}) {
  return (
    <AgentRunsTab
      {...props}
      renderRunDetail={(run) => {
        const idx = props.initialRuns.findIndex((item) => item.id === run.id);
        return (
          <RunDetail
            run={run} agentRouteId={props.agentRouteId} adapterType={props.adapterType}
            prevRunId={idx > 0 ? props.initialRuns[idx - 1]?.id ?? null : null}
            nextRunId={idx >= 0 && idx < props.initialRuns.length - 1 ? props.initialRuns[idx + 1]?.id ?? null : null}
            runIndex={idx >= 0 ? idx + 1 : null} runTotal={props.initialRuns.length}
          />
        );
      }}
    />
  );
}

export function RunDetail({
  run: initialRun, agentRouteId, adapterType,
  prevRunId = null, nextRunId = null, runIndex = null, runTotal = 0,
}: {
  run: HeartbeatRun | HeartbeatRunSummary; agentRouteId: string; adapterType: string;
  prevRunId?: string | null; nextRunId?: string | null; runIndex?: number | null; runTotal?: number;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useOptionalToast();
  const [copiedId, setCopiedId] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);
  useEffect(() => { setCopiedId(false); }, [initialRun.id]);
  const { data: hydratedRun } = useQuery({
    queryKey: queryKeys.runDetail(initialRun.id),
    queryFn: () => heartbeatsApi.get(initialRun.id),
    enabled: Boolean(initialRun.id),
  });
  const run = (hydratedRun ?? initialRun) as HeartbeatRun;
  const metrics = runMetrics(run);

  const cancelRun = useMutation({
    mutationFn: () => heartbeatsApi.cancel(run.id),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) }); },
  });

  const canResumeLostRun = run.errorCode === "process_lost" && run.status === "failed";
  const resumePayload = useMemo(() => buildWakePayload(run.contextSnapshot, run.id), [run.contextSnapshot, run.id]);
  const resumeRun = useMutation({
    mutationFn: async () => {
      const result = await agentsApi.wakeup(run.agentId, { source: "on_demand", triggerDetail: "manual", reason: "resume_process_lost_run", payload: resumePayload }, run.companyId);
      if (!("id" in result)) throw new Error("Resume request was skipped because the agent is not currently invokable.");
      return result;
    },
    onSuccess: (resumedRun) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      navigate(`/agents/${agentRouteId}/runs/${resumedRun.id}`);
    },
  });

  const canRetryRun = run.status === "failed" || run.status === "timed_out";
  const retryPayload = useMemo(() => buildWakePayload(run.contextSnapshot), [run.contextSnapshot]);
  const retryRun = useMutation({
    mutationFn: async () => {
      const result = await agentsApi.wakeup(run.agentId, { source: "on_demand", triggerDetail: "manual", reason: "retry_failed_run", payload: retryPayload }, run.companyId);
      if (!("id" in result)) throw new Error("Retry was skipped because the agent is not currently invokable.");
      return result;
    },
    onSuccess: (newRun) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, run.agentId) });
      if (newRun.agentId !== run.agentId) queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(run.companyId, newRun.agentId) });
      navigate(`/agents/${newRun.agentId}/runs/${newRun.id}`);
    },
  });

  const isRunning = run.status === "running" && !!run.startedAt && !run.finishedAt;
  const [elapsedSec, setElapsedSec] = useState<number>(() =>
    run.startedAt ? Math.max(0, Math.round((Date.now() - new Date(run.startedAt).getTime()) / 1000)) : 0,
  );

  useEffect(() => {
    if (!isRunning || !run.startedAt) return;
    const startMs = new Date(run.startedAt).getTime();
    setElapsedSec(Math.max(0, Math.round((Date.now() - startMs) / 1000)));
    const id = setInterval(() => setElapsedSec(Math.max(0, Math.round((Date.now() - startMs) / 1000))), 1000);
    return () => clearInterval(id);
  }, [isRunning, run.startedAt]);

  const timeFormat: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };
  const startTime = run.startedAt ? new Date(run.startedAt).toLocaleTimeString("en-US", timeFormat) : null;
  const endTime = run.finishedAt ? new Date(run.finishedAt).toLocaleTimeString("en-US", timeFormat) : null;
  const durationSec =
    run.startedAt && run.finishedAt
      ? Math.round((new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000)
      : null;
  const displayDurationSec = durationSec ?? (isRunning ? elapsedSec : null);
  // Unknown pricing must stay visible as the "—" badge instead of vanishing
  // behind a zero-cost usage block (P0-22).
  const hasUnknownPricing = resolveRunCostPricing(run).status === "unknown";
  const hasMetrics =
    metrics.input > 0 || metrics.output > 0 || metrics.cached > 0 || metrics.cost > 0 || hasUnknownPricing;
  const hasNonZeroExit = run.exitCode !== null && run.exitCode !== 0;

  const handleCopyRunId = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(run.id);
      setCopiedId(true);
      toast?.pushToast({ title: "Copied run ID", body: run.id.slice(0, 8), tone: "success" });
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedId(false), 1500);
    } catch {
      toast?.pushToast({ title: "Failed to copy run ID", tone: "error" });
    }
  };

  return (
    <div className="space-y-4 min-w-0 tabular-nums">
      <div className={RUN_DETAIL_PANEL_CLASS}>
        <div className="flex flex-col sm:flex-row">
          <div className="flex-1 p-4 space-y-3">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className={EYEBROW_CLASS}>실행 / Execution</div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Copy run ID ${run.id}`}
                    title={`Copy ${run.id}`}
                    onClick={() => void handleCopyRunId()}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-muted/40 px-2 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground tabular-nums"
                  >
                    <span>{run.id.slice(0, 8)}</span>
                    {copiedId ? <Check className="size-3 text-foreground" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  </button>
                  <span className="sr-only" role="status" aria-live="polite">{copiedId ? `Copied run ID ${run.id}` : ""}</span>
                  {runIndex !== null && runTotal > 1 && (
                    <span className="px-1 text-[11px] text-muted-foreground tabular-nums">{runIndex} / {runTotal}</span>
                  )}
                  <button type="button" aria-label="Previous run" disabled={!prevRunId} className={NAV_BTN_CLASS}
                    onClick={() => { if (prevRunId) navigate(`/agents/${agentRouteId}/runs/${prevRunId}`); }}>
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                  </button>
                  <button type="button" aria-label="Next run" disabled={!nextRunId} className={NAV_BTN_CLASS}
                    onClick={() => { if (nextRunId) navigate(`/agents/${agentRouteId}/runs/${nextRunId}`); }}>
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={run.status} />
                {(run.status === "running" || run.status === "queued") && (
                  <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive text-xs h-6 px-2" onClick={() => cancelRun.mutate()} disabled={cancelRun.isPending}>
                    {cancelRun.isPending ? "Cancelling…" : "Cancel"}
                  </Button>
                )}
                {canResumeLostRun && (
                  <Button type="button" variant="ghost" size="sm" className="text-xs h-6 px-2" onClick={() => resumeRun.mutate()} disabled={resumeRun.isPending}>
                    <RotateCcw className="size-3.5 mr-1" aria-hidden="true" />
                    {resumeRun.isPending ? "Resuming…" : "Resume"}
                  </Button>
                )}
                {canRetryRun && !canResumeLostRun && (
                  <Button type="button" variant="ghost" size="sm" className="text-xs h-6 px-2" onClick={() => retryRun.mutate()} disabled={retryRun.isPending}>
                    <RotateCcw className="size-3.5 mr-1" aria-hidden="true" />
                    {retryRun.isPending ? "Retrying…" : "Retry"}
                  </Button>
                )}
              </div>
            </div>
            {resumeRun.isError && <ErrorReferenceChip error={resumeRun.error} fallback="Failed to resume run" />}
            {retryRun.isError && <ErrorReferenceChip error={retryRun.error} fallback="Failed to retry run" />}
            {startTime && (
              <div className="space-y-1.5">
                <div className={EYEBROW_CLASS}>실행 시간 / Timing</div>
                <div className="text-sm font-mono text-foreground">
                  {startTime}
                  {endTime && <span className="text-muted-foreground"> &rarr; </span>}
                  {endTime}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {relativeTime(run.startedAt!)}
                  {run.finishedAt && <> &rarr; {relativeTime(run.finishedAt)}</>}
                </div>
                {displayDurationSec !== null && (
                  <div className="text-xs text-muted-foreground">
                    Duration: {displayDurationSec >= 60 ? `${Math.floor(displayDurationSec / 60)}m ${displayDurationSec % 60}s` : `${displayDurationSec}s`}
                  </div>
                )}
              </div>
            )}
            {run.error && <ErrorReferenceChip error={run.error} code={run.errorCode} allowDiagnosticExpand />}
            {hasNonZeroExit && (
              <div className="text-xs text-destructive">
                Exit code {run.exitCode}
                {run.signal && <span className="text-muted-foreground ml-1">(signal: {run.signal})</span>}
              </div>
            )}
          </div>

          {hasMetrics && (
            <div className="border-t sm:border-t-0 sm:border-l border-border p-4 grid grid-cols-2 gap-x-4 sm:gap-x-8 gap-y-3 content-center tabular-nums">
              <div className="col-span-2"><div className={EYEBROW_CLASS}>실행 사용량 / Usage</div></div>
              {([["Input", formatTokens(metrics.input)], ["Output", formatTokens(metrics.output)], ["Cached", formatTokens(metrics.cached)]] as const).map(([label, val]) => (
                <div key={label}>
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className="text-sm font-medium font-mono text-foreground">{val}</div>
                </div>
              ))}
              <div>
                <div className="text-xs text-muted-foreground">Cost</div>
                <div className="text-sm font-medium font-mono text-foreground"><RunCostValue run={run} fractionDigits={4} zeroLabel="-" /></div>
              </div>
            </div>
          )}
        </div>

        <RunSessionAndIssues run={run} adapterType={adapterType} />
      </div>

      {run.stderrExcerpt && (
        <div className="tactile-card rounded-xl border border-destructive/30 bg-destructive/5 p-3 space-y-2">
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-destructive">stderr</span>
          <pre tabIndex={0} className="rounded-lg border border-destructive/20 bg-card/80 p-3 text-xs font-mono text-destructive max-h-[min(20rem,36dvh)] overflow-y-auto overflow-x-auto whitespace-pre-wrap">
            {redactRunOutputText(run.stderrExcerpt, true)}
          </pre>
        </div>
      )}

      {run.stdoutExcerpt && !run.logRef && (
        <div className="tactile-card rounded-xl border border-border bg-card p-3 space-y-2">
          <span className={EYEBROW_CLASS}>stdout</span>
          <pre tabIndex={0} className="rounded-lg border border-border bg-muted/40 p-3 text-xs font-mono text-foreground max-h-[min(20rem,36dvh)] overflow-y-auto overflow-x-auto whitespace-pre-wrap">
            {redactRunOutputText(run.stdoutExcerpt, true)}
          </pre>
        </div>
      )}

      <TraceWaterfall run={run} adapterType={adapterType} />
      <LogViewer run={run} adapterType={adapterType} />
      <ScrollToBottom />
    </div>
  );
}
