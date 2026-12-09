import { AlertCircle, Clock, ExternalLink, FileCode2, Package, RotateCcw, Wrench } from "lucide-react";
import type { MissionWorkflowRun, MissionWorkflowStep } from "../../api/mission-workflow-types";
import { StatusBadge } from "../StatusBadge";
import { cn } from "../../lib/utils";
import { formatToolStepDuration, resolveToolStepPhase, TOOL_STEP_PHASE_META } from "./MissionToolStepList";

export interface MissionToolStepInspectorProps {
  step: MissionWorkflowStep;
  workflowRun: MissionWorkflowRun;
}

const SECTION_LABEL_CLS = "text-[11px] font-semibold uppercase text-muted-foreground";
const PRE_BOX_CLS =
  "max-h-[min(18rem,32dvh)] overflow-auto rounded-md border p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(parsed);
}

function isSafeLinkUrl(url: string | null | undefined): url is string {
  return Boolean(url && (url.startsWith("https://") || url.startsWith("http://") || url.startsWith("/")));
}

function CodeOutputSection({
  title,
  ariaLabel,
  content,
  destructive = false,
}: {
  title: string;
  ariaLabel: string;
  content: string;
  destructive?: boolean;
}) {
  return (
    <section className="space-y-1.5">
      <p className={cn(SECTION_LABEL_CLS, destructive && "flex items-center gap-1.5 text-destructive")}>
        {destructive && <AlertCircle className="size-3.5" aria-hidden="true" />}
        <span>{title}</span>
      </p>
      <pre
        tabIndex={0}
        role="region"
        aria-label={ariaLabel}
        className={cn(
          PRE_BOX_CLS,
          destructive ? "border-destructive/30 bg-destructive/10 text-destructive" : "border-border bg-muted/40 text-foreground",
        )}
      >
        {content}
      </pre>
    </section>
  );
}

export function MissionToolStepInspector({ step, workflowRun }: MissionToolStepInspectorProps) {
  const progress = step.toolProgress;
  const phase = resolveToolStepPhase(step);
  const phaseMeta = TOOL_STEP_PHASE_META[phase];
  const duration = formatToolStepDuration(step);
  const retryCount = progress?.retryCount ?? 0;
  const completedAt = progress?.completedAt ?? progress?.settledAt ?? step.completedAt;

  const toolNames = Array.from(
    new Set([progress?.toolName, ...step.toolNames].filter((name): name is string => Boolean(name?.trim()))),
  );

  const hasTelemetryBody = Boolean(
    step.description?.trim() ||
      progress?.argsPreview ||
      progress?.outputPreview ||
      progress?.error ||
      progress?.artifactPath ||
      step.workProducts.length > 0,
  );

  const timelineItems = [
    { label: "Queued", value: formatDateTime(progress?.queuedAt) },
    { label: "Claimed", value: formatDateTime(progress?.claimedAt) },
    { label: "Started", value: formatDateTime(step.startedAt) },
    { label: "Completed", value: formatDateTime(completedAt) },
    { label: "Duration", value: duration ?? "—" },
  ];

  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="Selected tool step details"
      className="rounded-md border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:max-h-[calc(100dvh-14rem)] xl:overflow-y-auto"
    >
      <div className="space-y-2.5 border-b border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Wrench className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <StatusBadge status={step.status} />
          <span className={cn("inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none", phaseMeta.pillClass)}>
            <span className={cn("size-1.5 rounded-full", phaseMeta.dotClass)} aria-hidden="true" />
            {phaseMeta.label}
          </span>
          {retryCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium tabular-nums text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300">
              <RotateCcw className="size-3" aria-hidden="true" />
              Retry {retryCount}
            </span>
          )}
          {step.iterationIndex !== undefined && step.iterationIndex > 0 && (
            <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
              Iter {step.iterationIndex}
              {step.reworkCap != null ? `/${step.reworkCap + (step.capBoost ?? 0)}` : ""}
            </span>
          )}
        </div>

        <h3 className="text-balance text-base font-semibold leading-tight text-foreground">{step.name}</h3>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate font-medium text-foreground/90">{workflowRun.workflowName?.trim() || "Workflow run"}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-[11px] tabular-nums">{step.stepId}</span>
          {toolNames.map((name) => (
            <span key={name} className="rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
              {name}
            </span>
          ))}
        </div>
      </div>

      <div className="space-y-4 px-4 py-4">
        <section className="space-y-2">
          <div className={cn("flex items-center gap-1.5", SECTION_LABEL_CLS)}>
            <Clock className="size-3.5" aria-hidden="true" />
            <span>Progress timeline</span>
          </div>
          <dl className="grid grid-cols-2 gap-2 rounded-md border border-border bg-muted/40 p-3 sm:grid-cols-3 lg:grid-cols-5">
            {timelineItems.map((item) => (
              <div key={item.label} className="min-w-0">
                <dt className="text-[11px] font-medium text-muted-foreground">{item.label}</dt>
                <dd className="mt-0.5 truncate font-mono text-xs tabular-nums text-foreground">{item.value}</dd>
              </div>
            ))}
          </dl>
          {(progress?.queueStatus || progress?.requestId || progress?.heartbeatRunId) && (
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              {progress.queueStatus && <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono">queue: {progress.queueStatus}</span>}
              {progress.requestId && <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono tabular-nums">req: {progress.requestId}</span>}
              {progress.heartbeatRunId && <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono tabular-nums">run: {progress.heartbeatRunId.slice(0, 8)}</span>}
            </div>
          )}
        </section>

        {step.description?.trim() && (
          <section className="space-y-1.5">
            <p className={SECTION_LABEL_CLS}>Description</p>
            <div
              tabIndex={0}
              role="region"
              aria-label="Tool step description"
              className="max-h-[min(14rem,28dvh)] overflow-y-auto overflow-x-hidden rounded-md border border-border bg-muted/40 px-3 py-2 text-pretty text-sm leading-relaxed text-foreground whitespace-pre-wrap break-words [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {step.description}
            </div>
          </section>
        )}

        {progress?.argsPreview && <CodeOutputSection title="Arguments" ariaLabel="Tool step arguments" content={progress.argsPreview} />}
        {progress?.outputPreview && <CodeOutputSection title="Output" ariaLabel="Tool step output" content={progress.outputPreview} />}
        {progress?.error && <CodeOutputSection title="Error" ariaLabel="Tool step error" content={progress.error} destructive />}

        {progress?.artifactPath && (
          <section className="space-y-1.5">
            <p className={cn("flex items-center gap-1.5", SECTION_LABEL_CLS)}>
              <FileCode2 className="size-3.5" aria-hidden="true" />
              <span>Artifact</span>
            </p>
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-foreground break-all">
              {progress.artifactPath}
            </div>
          </section>
        )}

        {step.workProducts.length > 0 && (
          <section className="space-y-1.5">
            <p className={cn("flex items-center gap-1.5", SECTION_LABEL_CLS)}>
              <Package className="size-3.5" aria-hidden="true" />
              <span>Work products</span>
            </p>
            <ul className="space-y-1.5">
              {step.workProducts.map((wp) => (
                <li key={wp.id} className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-medium text-foreground">{wp.title}</span>
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{wp.type} · {wp.status}</span>
                  </div>
                  {wp.summary && <p className="mt-1 text-pretty text-muted-foreground whitespace-pre-wrap break-words">{wp.summary}</p>}
                  {isSafeLinkUrl(wp.url) && (
                    <a href={wp.url} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                      <span>Open artifact</span>
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {!hasTelemetryBody && (
          <p className="rounded-md border border-dashed border-border bg-muted/20 px-3 py-4 text-center text-pretty text-xs text-muted-foreground">
            No arguments, output, or artifacts recorded for this tool step yet.
          </p>
        )}
      </div>
    </div>
  );
}
