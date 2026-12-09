import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Link } from "@/lib/router";
import { Identity } from "./Identity";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { deriveProjectUrlKey, type ActivityEvent, type Agent } from "@paperwork/shared";

const ACTION_VERBS: Record<string, string> = {
  "issue.created": "created", "issue.updated": "updated", "issue.deleted": "deleted",
  "issue.checked_out": "checked out", "issue.released": "released",
  "issue.comment_added": "commented on", "issue.commented": "commented on",
  "issue.attachment_added": "attached file to", "issue.attachment_removed": "removed attachment from",
  "issue.document_created": "created document for", "issue.document_updated": "updated document on",
  "issue.document_deleted": "deleted document from",
  "agent.created": "created", "agent.updated": "updated", "agent.paused": "paused",
  "agent.resumed": "resumed", "agent.terminated": "terminated",
  "agent.key_created": "created API key for", "agent.budget_updated": "updated budget for",
  "agent.runtime_session_reset": "reset session for",
  "heartbeat.invoked": "invoked heartbeat for", "heartbeat.cancelled": "cancelled heartbeat for",
  "approval.created": "requested approval", "approval.approved": "approved", "approval.rejected": "rejected",
  "project.created": "created", "project.updated": "updated", "project.deleted": "deleted",
  "goal.created": "created", "goal.updated": "updated", "goal.deleted": "deleted",
  "cost.reported": "reported cost for", "cost.recorded": "recorded cost for",
  "company.created": "created company", "company.updated": "updated company",
  "company.archived": "archived", "company.budget_updated": "updated budget for",
};

function humanizeValue(value: unknown): string {
  return typeof value === "string" ? value.replace(/_/g, " ") : String(value ?? "none");
}

function formatVerb(action: string, details?: Record<string, unknown> | null): string {
  if (action === "issue.updated" && details) {
    const previous = (details._previous ?? {}) as Record<string, unknown>;
    if (details.status !== undefined) {
      const from = previous.status;
      return from ? `changed status from ${humanizeValue(from)} to ${humanizeValue(details.status)} on` : `changed status to ${humanizeValue(details.status)} on`;
    }
    if (details.priority !== undefined) {
      const from = previous.priority;
      return from ? `changed priority from ${humanizeValue(from)} to ${humanizeValue(details.priority)} on` : `changed priority to ${humanizeValue(details.priority)} on`;
    }
  }
  return ACTION_VERBS[action] ?? action.replace(/[._]/g, " ");
}

function entityLink(entityType: string, entityId: string, name?: string | null): string | null {
  switch (entityType) {
    case "issue": return `/issues/${name ?? entityId}`;
    case "agent": return `/agents/${entityId}`;
    case "project": return `/projects/${deriveProjectUrlKey(name, entityId)}`;
    case "approval": return `/approvals/${entityId}`;
    default: return null;
  }
}

type ActivityTone = "lime" | "cobalt" | "amber";

function activityTone(event: ActivityEvent): ActivityTone {
  if (event.action.includes("cost") || event.action.includes("approval") || event.action.includes("paused")) return "amber";
  if (event.entityType === "heartbeat_run" || event.action.includes("created") || event.action.includes("resumed")) return "lime";
  return "cobalt";
}

const ACTIVITY_TONE_CLASSES: Record<ActivityTone, string> = {
  lime: "border-l-[var(--pw-lime)]",
  cobalt: "border-l-[var(--pw-cobalt)]",
  amber: "border-l-[var(--pw-amber)]",
};

async function copyTextToClipboard(payload: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(payload);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = payload;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;opacity:0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  if (!ok) throw new Error("Clipboard unavailable");
}

interface ActivityRowProps {
  event: ActivityEvent;
  agentMap: Map<string, Agent>;
  entityNameMap: Map<string, string>;
  entityTitleMap?: Map<string, string>;
  showCopyJson?: boolean;
  className?: string;
}

export function ActivityRow({
  event,
  agentMap,
  entityNameMap,
  entityTitleMap,
  showCopyJson = false,
  className,
}: ActivityRowProps) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current); }, []);

  async function handleCopyJson() {
    try {
      await copyTextToClipboard(JSON.stringify(event, null, 2));
      setCopyState("copied");
    } catch {
      setCopyState("error");
    }
    if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopyState("idle"), 2000);
  }

  const verb = formatVerb(event.action, event.details);
  const tone = activityTone(event);
  const isHeartbeatEvent = event.entityType === "heartbeat_run";
  const heartbeatAgentId = isHeartbeatEvent ? (event.details as Record<string, unknown> | null)?.agentId as string | undefined : undefined;
  const name = isHeartbeatEvent
    ? (heartbeatAgentId ? entityNameMap.get(`agent:${heartbeatAgentId}`) : null)
    : entityNameMap.get(`${event.entityType}:${event.entityId}`);
  const entityTitle = entityTitleMap?.get(`${event.entityType}:${event.entityId}`);
  const link = isHeartbeatEvent && heartbeatAgentId
    ? `/agents/${heartbeatAgentId}/runs/${event.entityId}`
    : entityLink(event.entityType, event.entityId, name);
  const actor = event.actorType === "agent" ? agentMap.get(event.actorId) : null;
  const eventActorName = (event as ActivityEvent & { actorName?: string | null }).actorName?.trim() || null;
  const actorName = actor?.name ?? (event.actorType === "system" ? "System" : event.actorType === "user" ? (eventActorName ?? "Board") : event.actorId || "Unknown");

  const inner = (
    <div className="flex items-baseline gap-3">
      <p className="flex-1 min-w-0 truncate">
        <Identity name={actorName} size="xs" className="align-baseline" />
        <span className="ml-1 text-muted-foreground">{verb} </span>
        {name && <span className="font-medium text-foreground">{name}</span>}
        {entityTitle && <span className="ml-1 text-muted-foreground">— {entityTitle}</span>}
      </p>
      <span className="shrink-0 pt-0.5 text-right font-mono text-xs tabular-nums text-muted-foreground">{timeAgo(event.createdAt)}</span>
    </div>
  );

  const classes = cn(
    "border-b border-l-2 border-border/60 px-3 py-2 text-sm tabular-nums transition-colors",
    ACTIVITY_TONE_CLASSES[tone],
    link && "hover:bg-accent/50",
    className,
  );

  const copyControl = showCopyJson ? (
    <div className="flex shrink-0 items-center">
      <button
        type="button"
        onClick={() => void handleCopyJson()}
        aria-label={`Copy JSON for ${event.action}`}
        title="Copy event JSON"
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-muted/60 px-1.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copyState === "copied" ? <Check className="size-3 text-[var(--pw-emerald)]" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
        <span>{copyState === "copied" ? "Copied" : "Copy JSON"}</span>
      </button>
      <span aria-live="polite" aria-atomic="true" className="sr-only">
        {copyState === "copied" ? "Activity JSON copied" : copyState === "error" ? "Failed to copy JSON" : ""}
      </span>
    </div>
  ) : null;

  if (link) {
    if (!copyControl) {
      return <Link to={link} className={cn(classes, "block cursor-pointer no-underline text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}>{inner}</Link>;
    }
    return (
      <div className={cn(classes, "flex items-center gap-2")}>
        <Link to={link} className="min-w-0 flex-1 cursor-pointer rounded-sm no-underline text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{inner}</Link>
        {copyControl}
      </div>
    );
  }

  return (
    <div className={cn(classes, copyControl && "flex items-center gap-2")}>
      {copyControl ? <div className="min-w-0 flex-1">{inner}</div> : inner}
      {copyControl}
    </div>
  );
}
