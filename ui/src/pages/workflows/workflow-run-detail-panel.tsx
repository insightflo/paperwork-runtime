import { lazy, Suspense, useMemo, useState, type JSX } from "react";
import { buildIssueHref } from "./routes.js";
import { currentBrowserPathname } from "./shared-controls.js";
// 그래프 미리보기도 무거운 graph-editor 묶음에 속하므로 필요할 때만 로드한다.
const LazyWorkflowRunGraphPreview = lazy(async () => ({ default: (await import("./graph-editor/GraphRunPreview.js")).WorkflowRunGraphPreview }));
import { usePluginAction, useWorkflowRunDetail } from "./workflow-page-api.js";
import { applyStepRunsToGraphSteps } from "./workflow-graph.js";
import { WorkflowReplacementProposal } from "./workflow-replacement-proposal.js";
import { deriveHarnessStatus } from "./workflow-harness-status.js";
import { LiveWorkflowHarnessBar } from "../../components/workflows/LiveWorkflowHarnessBar.js";
import { WorkflowHarnessStatusBar } from "../../components/workflows/WorkflowHarnessStatusBar.js";
import { cn } from "../../lib/utils";

const PANEL_MESSAGE =
  "tactile-card rounded-xl border-slate-200/90 bg-white px-3 py-2 text-xs text-slate-600 dark:border-white/[0.08] dark:bg-none dark:bg-card dark:text-slate-400";
const TABLE_HEAD =
  "h-8 px-3 text-left text-[10.5px] font-semibold uppercase tracking-[0.08em] text-slate-500 dark:text-slate-400";
const TABLE_CELL = "px-3 py-2.5 align-middle";
const ACTION_BUTTON =
  "inline-flex h-7 cursor-pointer items-center justify-center rounded-md border border-blue-500/25 bg-blue-500/10 px-2.5 text-xs font-semibold text-blue-700 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-blue-500/35 hover:border-blue-500/45 hover:bg-blue-500/15 disabled:cursor-not-allowed disabled:border-slate-200/90 disabled:bg-slate-100 disabled:text-slate-400 dark:border-cyan-400/25 dark:bg-cyan-400/10 dark:text-cyan-300 dark:focus-visible:ring-cyan-400/35 dark:hover:border-cyan-400/45 dark:hover:bg-cyan-400/15 dark:disabled:border-white/[0.07] dark:disabled:bg-white/[0.04] dark:disabled:text-slate-500";

function statusToneClass(status: string): string {
  const normalized = status.trim().toLowerCase();
  if (["cancelled", "canceled", "skipped"].includes(normalized)) {
    return "border-slate-300/80 bg-slate-500/10 text-slate-600 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-slate-400";
  }
  if (["active", "completed", "complete", "succeeded", "success", "done"].includes(normalized)) {
    return "border-emerald-600/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/10 dark:text-emerald-300";
  }
  if (["blocked", "failed", "failure", "error"].includes(normalized)) {
    return "border-rose-600/25 bg-rose-500/10 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300";
  }
  if (["running", "in_progress"].includes(normalized)) {
    return "border-cyan-600/25 bg-cyan-500/10 text-cyan-700 dark:border-cyan-400/25 dark:bg-cyan-400/10 dark:text-cyan-300";
  }
  if (["pending", "paused", "queued", "waiting"].includes(normalized)) {
    return "border-amber-600/25 bg-amber-500/10 text-amber-700 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-300";
  }
  return "border-slate-300/80 bg-slate-500/10 text-slate-600 dark:border-white/[0.1] dark:bg-white/[0.06] dark:text-slate-400";
}

export function WorkflowRunDetailPanel({
  companyId,
  runId,
  onRefreshOverview,
}: {
  companyId: string;
  runId: string;
  onRefreshOverview: () => Promise<void>;
}): JSX.Element {
  const detail = useWorkflowRunDetail(runId);
  const rerunStep = usePluginAction("rerun-step");
  const [pendingStepId, setPendingStepId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string>("");
  // Harness bar values depend on the selected run + its step runs, not on the graph projection.
  const harnessStatus = useMemo(() => (detail.data ? deriveHarnessStatus(detail.data) : null), [detail.data]);
  const runGraphSteps = useMemo(() => {
    const workflowSteps = detail.data?.workflow?.steps ?? [];
    const stepRuns = detail.data?.stepRuns ?? [];
    return applyStepRunsToGraphSteps(workflowSteps, stepRuns);
  }, [detail.data]);

  async function handleRerunStep(input: { stepRunId: string; issueId?: string | null }): Promise<void> {
    setPendingStepId(input.stepRunId);
    setActionError("");
    try {
      await rerunStep({
        companyId,
        stepRunId: input.stepRunId,
        issueId: input.issueId || undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setActionError(`Step rerun 실패: ${message}`);
      return;
    } finally {
      setPendingStepId(null);
    }
    // [S7-1 R1] 재실행은 성공했다 — 이후 갱신 실패를 거짓 실패로 보고하지 않는다(c1496a46e).
    //   갱신 실패는 각각의 오류 상태(런 상세 오류 표시·페이지 한 줄 안내)로 드러난다.
    await Promise.allSettled([detail.refresh(), onRefreshOverview()]);
  }

  if (detail.loading) {
    return <p className={PANEL_MESSAGE}>Loading step details...</p>;
  }

  if (detail.error) {
    return <p className={cn(PANEL_MESSAGE, "border-rose-300/70 text-rose-700 dark:border-rose-400/25 dark:text-rose-300")}>Failed to load step details: {detail.error.message}</p>;
  }

  if (!detail.data) {
    return <p className={PANEL_MESSAGE}>No step details available.</p>;
  }

  return (
    <div className="grid gap-2 tabular-nums">
      {actionError ? (
        <p className="rounded-md border border-rose-300/70 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/10 dark:text-rose-300">{actionError}</p>
      ) : null}
      {detail.data.run.status === "failed" && <WorkflowReplacementProposal key={`${companyId}:${runId}`} companyId={companyId} runId={runId} />}
      {harnessStatus ? (
        <LiveWorkflowHarnessBar
          runId={runId}
          isRunning={detail.data.run.status === "running" || detail.data.run.status === "pending"}
          fallback={(
            <WorkflowHarnessStatusBar
              route={harnessStatus.route}
              stallStatus={harnessStatus.stallStatus}
              idleMs={harnessStatus.idleMs}
              advisorGate={harnessStatus.advisorGate}
              successRatePct={harnessStatus.successRatePct}
            />
          )}
        />
      ) : null}
      <Suspense fallback={null}>
        <LazyWorkflowRunGraphPreview
          steps={runGraphSteps}
          pendingStepRunId={pendingStepId}
          onRerunStep={(input) => {
            void handleRerunStep({ stepRunId: input.stepRunId, issueId: input.issueId });
          }}
        />
      </Suspense>
      <div className="tactile-card overflow-hidden rounded-xl border-slate-200/90 bg-white dark:border-white/[0.08] dark:bg-none dark:bg-card">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead className="bg-slate-50/80 dark:bg-muted/40">
              <tr>
                <th className={TABLE_HEAD}>Step</th>
                <th className={TABLE_HEAD}>Issue</th>
                <th className={TABLE_HEAD}>Type</th>
                <th className={TABLE_HEAD}>Status</th>
                <th className={TABLE_HEAD}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80 dark:divide-white/[0.07]">
              {detail.data.stepRuns.map((step) => {
                const canRerun = Boolean(step.id && companyId.trim() && (step.issueId || step.id));
                const isPending = pendingStepId === step.id;
                return (
                  <tr key={step.id} className="transition-colors hover:bg-slate-50/90 dark:hover:bg-white/[0.045]">
                    <td className={TABLE_CELL}>
                      <div className="grid gap-0.5">
                        <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100">{step.stepTitle || step.stepId}</span>
                        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">{step.stepId}</span>
                      </div>
                    </td>
                    <td className={TABLE_CELL}>
                      {step.issueId ? (
                        <a
                          href={buildIssueHref({
                            issueId: step.issueId,
                            issueIdentifier: step.issueIdentifier,
                            currentPathname: currentBrowserPathname(),
                          })}
                          className="font-mono text-xs text-blue-600 no-underline transition-colors hover:text-blue-500 dark:text-cyan-300 dark:hover:text-cyan-200"
                          title={step.issueId}
                        >
                          {step.issueIdentifier || step.issueId.slice(0, 8)}
                        </a>
                      ) : (
                        <span className="text-xs text-slate-400 dark:text-slate-500">-</span>
                      )}
                    </td>
                    <td className={cn(TABLE_CELL, "text-xs text-slate-600 dark:text-slate-300")}>{step.stepType || "-"}</td>
                    <td className={TABLE_CELL}>
                      <span className={cn("inline-flex h-6 items-center rounded-full border px-2 text-[11px] font-semibold", statusToneClass(step.status))}>{step.status}</span>
                    </td>
                    <td className={TABLE_CELL}>
                      <button
                        type="button"
                        className={ACTION_BUTTON}
                        disabled={!canRerun || isPending}
                        onClick={() => {
                          void handleRerunStep({ stepRunId: step.id, issueId: step.issueId });
                        }}
                      >
                        {isPending ? "Rerunning..." : "Rerun Step"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
