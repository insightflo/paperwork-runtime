import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import type { CompanyDefaultLanguage, HeartbeatRun, Issue } from "@paperwork/shared";
import { ApprovalPayloadRenderer, approvalLabel } from "../ApprovalPayload";
import { PriorityIcon } from "../PriorityIcon";
import { StatusBadge } from "../StatusBadge";
import { readIssueIdFromRun } from "../../lib/inbox";
import { timeAgo } from "../../lib/timeAgo";
import { cn } from "../../lib/utils";
import type { TriageItem, TriageSummary } from "../../lib/inboxTriage";
import {
  clampText,
  DetailFrom,
  EvidenceSnippet,
  MAX_DESCRIPTION_CHARS,
  MetaGrid,
} from "./InboxDetailPrimitives";
import { CATEGORY, PILL, TACTILE_SURFACE } from "./InboxTriageList";

/** Full failure text for the detail pane (error first, stderr as fallback). */
export function runFailureDetail(run: HeartbeatRun): string {
  return run.error?.trim() || run.stderrExcerpt?.trim() || "Run exited with an error.";
}

export const DIFF_KEYS = ["diff", "patch", "unifiedDiff"];
export const EVIDENCE_KEYS = ["evidence", "rationale", "justification", "reason"];

/** Pull a diff/evidence text out of an approval payload, diffs first. */
export function approvalSnippet(payload: Record<string, unknown>): { text: string; isDiff: boolean } | null {
  const find = (keys: string[]): string | null => {
    for (const key of keys) {
      const value = payload[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return null;
  };
  const diff = find(DIFF_KEYS);
  if (diff) return { text: diff, isDiff: true };
  const evidence = find(EVIDENCE_KEYS);
  return evidence ? { text: evidence, isDiff: false } : null;
}

export function DetailTop({ item }: { item: TriageItem }) {
  const category = CATEGORY[item.kind];
  const ref = item.kind === "issue" ? item.issue.identifier ?? item.issue.id.slice(0, 8) : item.kind === "approval" ? item.approval.id.slice(0, 8) : item.run.id.slice(0, 8);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className={cn(PILL, category.className)}>{category.label}</span>
      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{ref}</span>
    </div>
  );
}

/** Right pane: vertical flex column, scrolling body, action bar pinned at the bottom. */
export function DetailPane({ shown, onBack, actionBar, children }: { shown: boolean; onBack: () => void; actionBar: ReactNode; children: ReactNode }) {
  return (
    <section aria-label="Inbox detail" data-testid="inbox-detail" className={cn(TACTILE_SURFACE, "min-w-0 flex-col overflow-hidden lg:flex lg:h-[calc(100dvh-5.75rem)]", shown ? "flex" : "hidden")}>
      <div className="rounded-t-[12px] border-b border-slate-200/80 bg-slate-50/95 px-3 py-1.5 dark:border-white/[0.06] dark:bg-[#090c12]/95 lg:hidden">
        <Button type="button" variant="ghost" size="xs" onClick={onBack}>← Back to list</Button>
      </div>
      <div className="min-w-0 flex-1 p-5 lg:overflow-y-auto">{children}</div>
      <div className="sticky bottom-0 flex flex-none flex-wrap items-center gap-2 rounded-b-[12px] border-t border-slate-200/80 bg-slate-50/95 px-4 py-2.5 backdrop-blur dark:border-white/[0.06] dark:bg-[#090c12]/95">
        {actionBar}
      </div>
    </section>
  );
}

export interface InboxDetailBodyProps {
  item: TriageItem | null;
  summary: TriageSummary | null;
  lang: CompanyDefaultLanguage;
  issueById: Map<string, Issue>;
  fadingOutIssues: ReadonlySet<string>;
  liveIssueIds: ReadonlySet<string>;
}

export function InboxDetailBody({ item, summary, lang, issueById, fadingOutIssues, liveIssueIds }: InboxDetailBodyProps) {
  if (!item || !summary) {
    return (
      <div className="flex h-full min-h-40 flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-slate-300/90 px-4 py-8 text-center dark:border-white/[0.12]">
        <p className="text-sm font-medium">Nothing to preview</p>
        <p className="text-xs text-muted-foreground">Pick an item from the list to see its full context here.</p>
      </div>
    );
  }

  if (item.kind === "approval") {
    const approval = item.approval;
    // Legacy rows can carry payload: null (or a non-object) despite the
    // non-null shared type; normalize so the detail preview never throws.
    const payload: Record<string, unknown> =
      approval.payload != null && typeof approval.payload === "object" ? approval.payload : {};
    const snippet = approvalSnippet(payload);
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <DetailTop item={item} />
        <h2 className="text-sm font-bold leading-snug [overflow-wrap:anywhere]">{summary.title}</h2>
        <DetailFrom dotClass="bg-primary">
          <b className="font-semibold text-foreground">{summary.agent}</b>
          <span>·</span>
          <span>{summary.time}</span>
          <span>·</span>
          <StatusBadge status={approval.status} />
        </DetailFrom>
        <MetaGrid
          rows={[
            ["Request", approvalLabel(approval.type, null, lang)],
            ["Status", <StatusBadge key="s" status={approval.status} />],
            ["Decided", approval.decidedAt ? timeAgo(approval.decidedAt) : "Awaiting decision"],
          ]}
        />
        <div className="min-w-0 overflow-x-auto">
          <ApprovalPayloadRenderer type={approval.type} payload={payload} />
        </div>
        {snippet && (
          <EvidenceSnippet text={snippet.text} label={snippet.isDiff ? "Context · evidence diff" : "Context · evidence"} />
        )}
        {approval.decisionNote && (
          <div>
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Decision note</h4>
            <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{approval.decisionNote}</p>
          </div>
        )}
      </div>
    );
  }

  if (item.kind === "failed_run") {
    const run = item.run;
    const issueId = readIssueIdFromRun(run);
    const issue = issueId ? issueById.get(issueId) ?? null : null;
    return (
      <div className="flex min-w-0 flex-col gap-3">
        <DetailTop item={item} />
        <h2 className="text-sm font-bold leading-snug [overflow-wrap:anywhere]">
          {issue ? (
            <>
              <span className="mr-1.5 font-mono text-xs font-normal text-muted-foreground">{issue.identifier ?? issue.id.slice(0, 8)}</span>
              {issue.title}
            </>
          ) : (
            <>Failed run{summary.agent !== "Unknown agent" ? ` — ${summary.agent}` : ""}</>
          )}
        </h2>
        <DetailFrom dotClass="bg-red-500 dark:bg-red-400">
          <b className="font-semibold text-foreground">{summary.agent}</b>
          <span>·</span>
          <span>{summary.time}</span>
          <span>·</span>
          <StatusBadge status={run.status} />
        </DetailFrom>
        {issue && (
          <MetaGrid
            rows={[
              ["Work item", <Link key="i" className="underline underline-offset-2 hover:text-foreground" to={`/issues/${issue.identifier ?? issue.id}`}>{issue.title}</Link>],
              ["Status", <StatusBadge key="s" status={issue.status} />],
            ]}
          />
        )}
        <EvidenceSnippet text={runFailureDetail(run)} label="Failure detail" />
        {issue?.description && (
          <div>
            <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Work item description</h4>
            <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{clampText(issue.description, MAX_DESCRIPTION_CHARS)}</p>
          </div>
        )}
      </div>
    );
  }

  const issue = item.issue;
  const isUnread = !!issue.isUnreadForMe && !fadingOutIssues.has(issue.id);
  const live = liveIssueIds.has(issue.id);
  const description = issue.description?.trim();
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <DetailTop item={item} />
      <h2 className="text-sm font-bold leading-snug [overflow-wrap:anywhere]">{issue.title}</h2>
      <DetailFrom dotClass={isUnread ? "bg-primary" : "bg-transparent"}>
        <b className="font-semibold text-foreground">{summary.agent}</b>
        <span>·</span>
        <span>updated {timeAgo(issue.updatedAt)}</span>
        {issue.lastExternalCommentAt && (
          <>
            <span>·</span>
            <span>commented {timeAgo(issue.lastExternalCommentAt)}</span>
          </>
        )}
      </DetailFrom>
      <MetaGrid
        rows={[
          ["Status", <StatusBadge key="s" status={issue.status} />],
          ["Priority", <span key="p" className="inline-flex items-center gap-1.5"><PriorityIcon priority={issue.priority} />{issue.priority}</span>],
          ["Project", issue.project?.name ?? "—"],
          ["Run", live ? <span key="l" className="font-medium text-blue-600 dark:text-blue-400">Agent running</span> : "No active run"],
        ]}
      />
      <div>
        <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Description</h4>
        {description ? (
          <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{clampText(description, MAX_DESCRIPTION_CHARS)}</p>
        ) : (
          <p className="text-sm text-muted-foreground">No description.</p>
        )}
      </div>
    </div>
  );
}
