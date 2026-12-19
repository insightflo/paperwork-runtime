import { useState } from "react";
import { Link } from "@/lib/router";
import { User, Wrench } from "lucide-react";
import {
  missionsApi,
  type MissionWorkflowStep,
} from "../../api/missions";
import { createIssueDetailLocationState } from "../../lib/issueDetailBreadcrumb";
import { cn, formatDateTime } from "../../lib/utils";
import { getStepAssignee } from "./dag-navigation";
import {
  backEdgeDependencies,
  describeConditionalDependency,
  forwardConditionalDependencies,
} from "./workflow-dag-graph-primitives";
import {
  formatStatusLabel,
  STEP_STATUS_TONE,
  WorkProductCard,
} from "./workflow-run-list";

export function WorkflowStepRow({
  missionId,
  step,
  steps,
  agentMap,
  stepRunId,
  onCapBoosted,
}: {
  missionId: string;
  step: MissionWorkflowStep;
  steps: MissionWorkflowStep[];
  agentMap: Record<string, string>;
  stepRunId: string | null;
  onCapBoosted?: () => void;
}) {
  const dependencyNames = step.dependencies.map(
    (dependencyId) => steps.find((candidate) => candidate.stepId === dependencyId)?.name ?? dependencyId,
  );
  const conditionalNames = forwardConditionalDependencies(step).map(
    (edge) => describeConditionalDependency(edge, steps),
  );
  const backEdgeNames = backEdgeDependencies(step).map((edge) => {
    const name = steps.find((candidate) => candidate.stepId === edge.stepId)?.name ?? edge.stepId;
    return `rework ×${edge.maxIterations ?? "?"}: ${name}`;
  });
  const hasForwardDependencies = dependencyNames.length > 0 || conditionalNames.length > 0;
  const assignee = getStepAssignee(step, agentMap);
  const workProducts = step.workProducts ?? [];
  const [boostAmount, setBoostAmount] = useState(1);
  const [boostReason, setBoostReason] = useState("");
  const [boostState, setBoostState] = useState<"idle" | "busy" | "done" | "error">("idle");
  const [boostError, setBoostError] = useState<string | null>(null);

  const hasReworkCap = typeof step.reworkCap === "number" && step.reworkCap > 0;
  const effectiveCap = hasReworkCap ? step.reworkCap! + (step.capBoost ?? 0) : null;
  const capExhausted = hasReworkCap && (step.iterationIndex ?? 0) >= (step.reworkCap ?? 0) + (step.capBoost ?? 0);

  async function handleBoost() {
    if (!stepRunId) return;
    setBoostState("busy");
    setBoostError(null);
    try {
      await missionsApi.grantQaReworkCapBoost(stepRunId, boostAmount, boostReason.trim() || undefined);
      setBoostState("done");
      onCapBoosted?.();
    } catch (error) {
      setBoostState("error");
      setBoostError(error instanceof Error ? error.message : "Failed to grant rework cap boost");
    }
  }

  return (
    <div className="rounded-[10px] border border-border bg-muted/40 px-3 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] dark:border-border dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={cn(
                "h-2.5 w-2.5 shrink-0 rounded-full",
                STEP_STATUS_TONE[step.status] ?? STEP_STATUS_TONE.pending,
              )}
            />
            <span className="truncate text-sm font-medium">{step.name}</span>
            <span className="shrink-0 rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-xs font-semibold uppercase tracking-[0.12em] text-slate-500 dark:border-border dark:bg-muted/40 dark:text-muted-foreground">
              {formatStatusLabel(step.status)}
            </span>
            {hasReworkCap ? (
              <span
                className={cn(
                  "shrink-0 rounded border px-1.5 py-0.5 text-xs uppercase tracking-wide",
                  capExhausted ? "border-red-500/60 bg-red-500/10 text-red-600 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-300" : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-400",
                )}
                title={capExhausted ? "QA rework cap exhausted — automatic rework stopped" : "QA rework budget"}
              >
                QA rework {step.iterationIndex ?? 0}/{effectiveCap}
                {(step.capBoost ?? 0) > 0 ? ` (+${step.capBoost} boost)` : ""}
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5",
                assignee.kind === "tool"
                  ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:border-cyan-400/30 dark:bg-cyan-400/10 dark:text-cyan-300"
                  : assignee.kind === "agent"
                    ? "border-cyan-600/40 bg-cyan-500/10 text-cyan-700 dark:border-[var(--pw-cobalt)]/30 dark:bg-[var(--pw-cobalt-soft)] dark:text-[var(--pw-cobalt)]"
                    : "border-border bg-muted/40 text-slate-500 dark:border-border dark:bg-muted/40 dark:text-muted-foreground",
              )}
              title={assignee.title}
            >
              {assignee.kind === "tool" ? (
                <Wrench className="h-3 w-3" />
              ) : (
                <User className="h-3 w-3" />
              )}
              <span>Assignee: {assignee.label}</span>
            </span>
            {hasForwardDependencies ? (
              <span>Depends on: {[...dependencyNames, ...conditionalNames].join(", ")}</span>
            ) : backEdgeNames.length > 0 ? (
              <span>Rework loop target</span>
            ) : (
              <span>Entry step</span>
            )}
            {backEdgeNames.length > 0 ? (
              <span className="text-amber-600 dark:text-amber-400">{backEdgeNames.join(", ")}</span>
            ) : null}
          </div>
          {hasReworkCap && capExhausted && stepRunId ? (
            <div className="mt-1 flex flex-wrap items-center gap-2 rounded border border-red-500/30 bg-red-500/5 px-2 py-1.5">
              <span className="text-xs text-muted-foreground">QA rework cap reached. Grant a temporary boost:</span>
              <input
                type="number"
                min={1}
                max={50}
                step={1}
                value={boostAmount}
                onChange={(event) => setBoostAmount(Number(event.target.value) || 1)}
                aria-label="Boost amount"
                className="w-16 rounded-md border border-border bg-card px-1.5 py-0.5 text-xs text-foreground outline-none transition-colors focus:border-[var(--pw-cobalt)] focus:ring-2 focus:ring-[var(--pw-cobalt)]/15 dark:border-border dark:bg-background dark:text-foreground dark:focus:border-[var(--pw-cobalt)] dark:focus:ring-[var(--pw-cobalt)]/20"
              />
              <input
                type="text"
                value={boostReason}
                onChange={(event) => setBoostReason(event.target.value)}
                placeholder="Reason (optional)"
                aria-label="Boost reason"
                className="min-w-32 flex-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-xs text-foreground outline-none transition-colors focus:border-[var(--pw-cobalt)] focus:ring-2 focus:ring-[var(--pw-cobalt)]/15 dark:border-border dark:bg-background dark:text-foreground dark:focus:border-[var(--pw-cobalt)] dark:focus:ring-[var(--pw-cobalt)]/20"
              />
              <button
                type="button"
                disabled={boostState === "busy"}
                onClick={() => void handleBoost()}
                className="rounded-md border border-emerald-600/35 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 disabled:opacity-60 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-400 dark:hover:bg-emerald-400/15"
              >
                {boostState === "busy" ? "Granting" : "Grant"}
              </button>
            </div>
          ) : null}
          {boostState === "done" ? (
            <p aria-live="polite" className="text-xs text-emerald-600 dark:text-emerald-400">Cap boost granted. The next workflow sync will allow more rework.</p>
          ) : null}
          {boostState === "error" ? (
            <p role="alert" className="text-xs text-destructive">{boostError}</p>
          ) : null}
          {step.toolNames.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {step.toolNames.map((toolName) => (
                <span
                  key={`${step.stepId}-${toolName}`}
                  className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 dark:border-border dark:bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground"
                >
                  {toolName}
                </span>
              ))}
            </div>
          ) : null}
          {step.knowledgeBaseIds.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {step.knowledgeBaseIds.map((knowledgeBaseId) => (
                <span
                  key={`${step.stepId}-${knowledgeBaseId}`}
                  className="rounded-md border border-border bg-muted/40 px-1.5 py-0.5 dark:border-border dark:bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground"
                >
                  kb:{knowledgeBaseId}
                </span>
              ))}
            </div>
          ) : null}
          {step.description ? <p className="text-xs text-muted-foreground">{step.description}</p> : null}
        </div>
        {workProducts.length > 0 ? (
          <div className="w-[20rem] shrink-0 space-y-1.5 rounded-[10px] border border-border bg-muted/40 p-2 dark:border-border dark:bg-card">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Work products · {workProducts.length}
            </p>
            <div className="space-y-1.5">
              {workProducts.map((product) => (
                <WorkProductCard key={product.id} product={product} />
              ))}
            </div>
          </div>
        ) : null}
        <div className="w-[16rem] shrink-0 space-y-1 text-right">
          {step.issue ? (
            <Link
              to={`/issues/${step.issue.identifier ?? step.issue.id}`}
              state={createIssueDetailLocationState("Mission", `/missions/${missionId}`)}
              className="block rounded-[10px] border border-border bg-card px-2 py-1 text-xs no-underline shadow-[inset_0_1px_0_rgba(255,255,255,0.65)] transition-colors hover:border-[var(--pw-cobalt)]/35 hover:bg-accent dark:border-border dark:bg-background dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] dark:hover:border-[var(--pw-cobalt)]/40 dark:hover:bg-accent"
            >
              <span className="block truncate font-mono text-muted-foreground">
                {step.issue.identifier ?? step.issue.id}
              </span>
              <span className="block truncate">{step.issue.title}</span>
              <span className="block truncate text-muted-foreground">
                Issue: {formatStatusLabel(step.issue.status)}
              </span>
            </Link>
          ) : (
            <div className="rounded-[10px] border border-dashed border-border bg-muted/40 px-2 py-1 text-xs text-slate-500 dark:border-border dark:bg-muted/40 dark:text-muted-foreground">
              Issue pending
            </div>
          )}
          <div className="space-y-0.5 text-xs leading-tight text-muted-foreground">
            <div>Started: {step.startedAt ? formatDateTime(step.startedAt) : "—"}</div>
            <div>Ended: {step.completedAt ? formatDateTime(step.completedAt) : "—"}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

