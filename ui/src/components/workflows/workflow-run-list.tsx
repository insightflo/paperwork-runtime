import { useState, type ReactNode } from "react";
import { GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import type {
  MissionWorkflowRun,
  MissionWorkflowStepWorkProduct,
} from "../../api/missions";
import { cn, formatDateTime } from "../../lib/utils";
import { openWorkProductInBrowser } from "../../lib/workProductOpen";
import { WorkflowStepRow } from "./workflow-step-row";

const RUN_STATUS_TONE: Record<string, string> = {
  pending: "border-amber-600/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-300",
  running: "border-cyan-600/35 bg-cyan-500/10 text-cyan-700 dark:border-cyan-400/35 dark:bg-cyan-400/10 dark:text-cyan-300",
  completed: "border-emerald-600/35 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300",
  failed: "border-red-500/40 bg-red-500/10 text-red-700 dark:border-red-400/35 dark:bg-red-500/10 dark:text-red-300",
  cancelled: "border-slate-400/40 bg-slate-500/10 text-slate-600 dark:border-slate-400/30 dark:bg-slate-400/10 dark:text-slate-300",
};


export const STEP_STATUS_TONE: Record<string, string> = {
  pending: "bg-amber-500 dark:bg-amber-400",
  running: "bg-cyan-500 shadow-[0_0_8px_rgba(6,182,212,0.35)] dark:bg-cyan-400 dark:shadow-[0_0_10px_rgba(34,211,238,0.55)]",
  completed: "bg-emerald-500 dark:bg-emerald-400 dark:shadow-[0_0_10px_rgba(52,211,153,0.45)]",
  failed: "bg-red-500 dark:bg-red-400 dark:shadow-[0_0_10px_rgba(248,113,113,0.42)]",
  skipped: "bg-slate-400 dark:bg-slate-500 dark:shadow-[0_0_10px_rgba(148,163,184,0.42)]",
};

export function formatStatusLabel(status: string) {
  return status.replace(/_/g, " ");
}

export function WorkflowRunSummaryHeader({
  run,
  actions,
}: {
  run: MissionWorkflowRun;
  actions?: ReactNode;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold tracking-[-0.01em] text-foreground truncate">
            {run.workflowName ?? "Unnamed workflow"}
          </p>
          <p className="font-mono text-xs tabular-nums text-muted-foreground truncate">{run.id}</p>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "rounded-md border px-2 py-1 font-mono text-xs font-semibold uppercase tracking-[0.12em]",
              RUN_STATUS_TONE[run.status] ?? RUN_STATUS_TONE.pending,
            )}
          >
            {formatStatusLabel(run.status)}
          </span>
          {actions}
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
        <span>Triggered by: {run.triggeredBy}</span>
        <span>Started: {run.startedAt ? formatDateTime(run.startedAt) : "—"}</span>
        <span>Ended: {run.completedAt ? formatDateTime(run.completedAt) : "—"}</span>
        <span>Steps: {run.progress.totalSteps}</span>
        <span>Completed: {run.progress.completedSteps}</span>
        {run.progress.runningSteps > 0 ? <span>Running: {run.progress.runningSteps}</span> : null}
        {run.progress.failedSteps > 0 ? <span>Failed: {run.progress.failedSteps}</span> : null}
        {run.progress.skippedSteps > 0 ? <span>Skipped: {run.progress.skippedSteps}</span> : null}
      </div>
    </>
  );
}

export function WorkflowRunList({
  runs,
  missionId,
  agentMap,
}: {
  runs: MissionWorkflowRun[];
  missionId: string;
  agentMap: Record<string, string>;
}) {
  if (runs.length === 0) {
    return (
      <div className="tactile-card rounded-[12px] border border-dashed border-border bg-card p-4 text-center text-slate-900 dark:border-border dark:bg-card dark:text-foreground">
        <GitBranch className="h-6 w-6 mx-auto mb-2 text-muted-foreground" />
        <p className="text-sm font-medium">No workflow runs for this mission yet.</p>
        <p className="text-xs text-muted-foreground mt-1">
          Mission-linked workflow runs will appear here once execution starts.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {runs.map((run) => (
        <div key={run.id} className="tactile-card rounded-[12px] border-[var(--pw-hairline)] bg-card p-4 space-y-2 text-slate-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_10px_28px_rgba(15,23,42,0.10)] dark:border-border dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_rgba(0,0,0,0.42)]">
          <WorkflowRunSummaryHeader run={run} />
          {run.steps.length > 0 ? (
            <div className="space-y-2 border-t border-border pt-3 dark:border-border">
              {run.steps.map((step) => (
                <WorkflowStepRow
                  key={`${run.id}-${step.stepId}`}
                  missionId={missionId}
                  step={step}
                  steps={run.steps}
                  agentMap={agentMap}
                  stepRunId={step.stepRunId ?? null}
                />
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function WorkProductCard({
  product,
}: {
  product: MissionWorkflowStepWorkProduct;
}) {
  const [openingProductId, setOpeningProductId] = useState<string | null>(null);
  const [openedProductId, setOpenedProductId] = useState<string | null>(null);
  const [openErrorProductId, setOpenErrorProductId] = useState<string | null>(null);

  async function openWorkProduct() {
    setOpeningProductId(product.id);
    setOpenedProductId(null);
    setOpenErrorProductId(null);
    try {
      await openWorkProductInBrowser(product.id);
      setOpenedProductId(product.id);
    } catch {
      setOpenErrorProductId(product.id);
    } finally {
      setOpeningProductId(null);
    }
  }

  return (
    <div className="rounded-[10px] border border-border bg-card px-2 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:border-border dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          {product.url ? (
            <a
              href={product.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block truncate text-xs font-medium underline-offset-2 hover:underline"
            >
              {product.title}
            </a>
          ) : (
            <p className="truncate text-xs font-medium">{product.title}</p>
          )}
          <div className="flex flex-wrap gap-1 text-xs uppercase tracking-wide text-muted-foreground">
            <span className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 dark:border-border dark:bg-muted/40">{product.type}</span>
            <span className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 dark:border-border dark:bg-muted/40">{formatStatusLabel(product.status)}</span>
            {product.isPrimary ? (
              <span className="rounded-md border border-emerald-600/35 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-400">Primary</span>
            ) : null}
          </div>
          {product.summary ? <p className="text-xs text-muted-foreground">{product.summary}</p> : null}
          {openedProductId === product.id ? <p aria-live="polite" className="text-xs text-emerald-600 dark:text-emerald-400">Opened</p> : null}
          {openErrorProductId === product.id ? <p role="alert" className="text-xs text-destructive">Open failed</p> : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 shrink-0 px-2 text-xs"
          onClick={() => void openWorkProduct()}
          disabled={openingProductId === product.id}
        >
          {openingProductId === product.id ? "Opening…" : "Open"}
        </Button>
      </div>
    </div>
  );
}

