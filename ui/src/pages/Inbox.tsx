import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Link, useLocation, useNavigate } from "@/lib/router";
import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { accessApi } from "../api/access";
import { ApiError } from "../api/client";
import { dashboardApi } from "../api/dashboard";
import { ACTIVE_ISSUE_STATUS_FILTER, issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { createIssueDetailLocationState } from "../lib/issueDetailBreadcrumb";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { PriorityIcon } from "../components/PriorityIcon";
import { StatusBadge } from "../components/StatusBadge";
import { ApprovalPayloadRenderer, approvalLabel } from "../components/ApprovalPayload";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Tabs } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Archive, Check, Inbox as InboxIcon, RotateCcw } from "lucide-react";
import { PageTabBar } from "../components/PageTabBar";
import type { Approval, HeartbeatRun, Issue, JoinRequest } from "@paperwork/shared";
import {
  ACTIONABLE_APPROVAL_STATUSES,
  getApprovalsForTab,
  getInboxWorkItems,
  getRecentTouchedIssues,
  readIssueIdFromRun,
  InboxApprovalFilter,
  saveLastInboxTab,
  shouldShowHeartbeatLoadMoreSection,
  shouldShowInboxSection,
  type InboxTab,
  type InboxWorkItem,
} from "../lib/inbox";
import { useDismissedInboxItems } from "../hooks/useInboxBadge";
import { HumanReviewPacket } from "../components/HumanReviewPacket";
import { InboxQuickSearch, matchesInboxSearch } from "../components/inbox/InboxQuickSearch";
import { InboxBulkBar, InboxSelectCheckbox, runBoundedSettled } from "../components/inbox/InboxBulkBar";
import { selectInboxRange, useInboxTriageShortcuts, type InboxFilterSlot } from "../components/inbox/triage-shortcuts";
import {
  clampText,
  DetailFrom,
  EvidenceSnippet,
  InboxAlertRow,
  MAX_DESCRIPTION_CHARS,
  MetaGrid,
} from "../components/inbox/InboxDetailPrimitives";
import {
  attentionItemToRun,
  isFailedRunAttentionItem,
  useInboxHeartbeatData,
} from "../hooks/useInboxHeartbeatData";

type InboxCategoryFilter = "everything" | "issues_i_touched" | "join_requests" | "approvals" | "failed_runs" | "alerts";
/** Telemetry-strip filter keys; "none" shows everything. */
type TelemetryFilter = "none" | "approvals" | "failed" | "joins" | "alerts" | "live";
type SectionKey = "work_items" | "join_requests" | "alerts";

type TriageItem = InboxWorkItem;
type TriageKind = TriageItem["kind"];

/** Stable list/detail identity per work item. */
function triageKey(item: TriageItem): string {
  if (item.kind === "issue") return `issue:${item.issue.id}`;
  if (item.kind === "approval") return `approval:${item.approval.id}`;
  return `run:${item.run.id}`;
}

/**
 * Archive (dismiss) key for an approval. Scoped to its current status so a
 * locally archived request that later changes state reappears in the triage
 * list instead of staying hidden.
 */
function archivedApprovalKey(approval: Approval): string {
  return `approval:${approval.id}:${approval.status}`;
}

/** Approvals that can be decided right from the inbox (same rule as the old row). */
function isDecidableApproval(approval: Approval): boolean {
  return approval.type !== "budget_override_required" && ACTIONABLE_APPROVAL_STATUSES.has(approval.status);
}

/** Full failure text for the detail pane (error first, stderr as fallback). */
function runFailureDetail(run: HeartbeatRun): string {
  return run.error?.trim() || run.stderrExcerpt?.trim() || "Run exited with an error.";
}

const DIFF_KEYS = ["diff", "patch", "unifiedDiff"];
const EVIDENCE_KEYS = ["evidence", "rationale", "justification", "reason"];

/** Pull a diff/evidence text out of an approval payload, diffs first. */
function approvalSnippet(payload: Record<string, unknown>): { text: string; isDiff: boolean } | null {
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

const PILL = "shrink-0 rounded-md px-1.5 py-0.5 text-[9.5px] font-bold uppercase leading-3.5 tracking-[0.1em]";

const CATEGORY: Record<TriageKind, { label: string; className: string }> = {
  issue: {
    label: "Issue",
    className: "border border-blue-500/25 bg-blue-500/10 text-blue-700 dark:border-[var(--pw-cobalt)]/30 dark:bg-[var(--pw-cobalt)]/12 dark:text-[#93c5fd]",
  },
  approval: {
    label: "Approval",
    className: "border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:border-[#f59e0b]/35 dark:bg-[#f59e0b]/12 dark:text-[#fcd34d]",
  },
  failed_run: {
    label: "Failed run",
    className: "border border-rose-500/30 bg-rose-500/10 text-rose-700 dark:border-[#f87171]/35 dark:bg-[#f87171]/12 dark:text-[#fca5a5]",
  },
};

const TACTILE_SURFACE =
  "tactile-card rounded-[12px] border-slate-200/90 bg-white/95 dark:border-white/[0.08] dark:bg-none dark:bg-card";
const STRIP_CLASS =
  "cockpit-strip tactile-card h-8 w-full gap-0 overflow-x-auto rounded-[12px] border-slate-200/90 bg-white/95 dark:border-white/[0.08] dark:bg-none dark:bg-card";
const TOOLBAR_CLASS =
  "cockpit-toolbar tactile-card h-10 w-full overflow-x-auto rounded-[12px] border-slate-200/90 bg-white/95 px-2 dark:border-white/[0.08] dark:bg-none dark:bg-card";

const KBD =
  "rounded-md border border-slate-200/90 bg-white px-1.5 font-mono text-[10px] leading-4 text-slate-600 shadow-[inset_0_-1px_0_rgba(15,23,42,0.06)] dark:border-white/[0.1] dark:bg-background dark:text-[#8b97ad]";

function Kbd({ children }: { children: string }) {
  return <kbd className={KBD}>{children}</kbd>;
}

interface TriageSummary {
  title: string;
  agent: string;
  time: string;
  unread: boolean;
  detailTo: string;
}

function summarizeItem(item: TriageItem, lang: ReturnType<typeof useCompanyLanguage>, agentName: (id: string | null) => string | null, issueById: Map<string, Issue>): TriageSummary {
  if (item.kind === "issue") {
    const issue = item.issue;
    return {
      title: issue.title,
      agent: agentName(issue.assigneeAgentId) ?? "Unassigned",
      time: issue.lastExternalCommentAt ? `commented ${timeAgo(issue.lastExternalCommentAt)}` : `updated ${timeAgo(issue.updatedAt)}`,
      unread: !!issue.isUnreadForMe,
      detailTo: `/issues/${issue.identifier ?? issue.id}`,
    };
  }
  if (item.kind === "approval") {
    const approval = item.approval;
    return {
      title: approvalLabel(approval.type, approval.payload, lang),
      agent: agentName(approval.requestedByAgentId) ?? (approval.requestedByUserId ? "Board member" : approval.requestedByPluginId ? "Plugin" : "System"),
      time: `updated ${timeAgo(approval.updatedAt)}`,
      unread: ACTIONABLE_APPROVAL_STATUSES.has(approval.status),
      detailTo: `/approvals/${approval.id}`,
    };
  }
  const run = item.run;
  const issueId = readIssueIdFromRun(run);
  const issue = issueId ? issueById.get(issueId) ?? null : null;
  return {
    title: issue ? `${issue.identifier ?? issue.id.slice(0, 8)} · ${issue.title}` : "Failed run",
    agent: agentName(run.agentId) ?? "Unknown agent",
    time: `failed ${timeAgo(run.createdAt)}`,
    unread: true,
    detailTo: `/agents/${run.agentId}/runs/${run.id}`,
  };
}

function updateIdSet(setter: Dispatch<SetStateAction<Set<string>>>, ids: readonly string[], add: boolean) {
  if (ids.length === 0) return;
  setter((prev) => {
    const next = new Set(prev);
    for (const id of ids) {
      if (add) next.add(id);
      else next.delete(id);
    }
    return next;
  });
}

/** Compact scannable master-list row with Combo 1 status pulses and touch-safe quick actions. */
function TriageListRow({
  item, summary, selected, checked, live, onSelect, onToggleCheck,
  onApprove, approveDisabled, approveTitle,
  onRetry, retryDisabled, retrying, retryTitle, retryLabel,
  onArchive, archiveDisabled, archiveTitle,
}: {
  item: TriageItem; summary: TriageSummary; selected: boolean; checked?: boolean; live: boolean;
  onSelect: () => void; onToggleCheck?: (shiftKey: boolean) => void;
  onApprove?: () => void; approveDisabled?: boolean; approveTitle?: string;
  onRetry?: () => void; retryDisabled?: boolean; retrying?: boolean; retryTitle?: string; retryLabel?: string;
  onArchive?: () => void; archiveDisabled?: boolean; archiveTitle?: string;
}) {
  const retryable = item.kind === "failed_run" && !!onRetry;
  const category = CATEGORY[item.kind];
  const indicatorClass = live
    ? "bg-emerald-700 animate-pulse dark:bg-emerald-300"
    : item.kind === "failed_run"
      ? "bg-rose-500 shadow-[0_0_8px_rgba(248,113,113,0.7)] animate-pulse dark:bg-destructive"
      : item.kind === "approval" && summary.unread
        ? "bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.65)] animate-pulse dark:bg-amber-400"
        : summary.unread
          ? "bg-blue-500 shadow-[0_0_6px_rgba(96,165,250,0.65)] dark:bg-[var(--pw-cobalt)]"
          : "bg-transparent";
  const rowActionBtn =
    "inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-md border opacity-100 transition-opacity focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-7 sm:min-w-7 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100";
  return (
    <li
      className={cn(
        "group relative flex items-stretch border-b border-border/70 transition-colors last:border-b-0",
        selected
          ? "bg-primary/10 shadow-[inset_2px_0_0_var(--pw-cobalt)]"
          : checked
            ? "bg-accent/40"
            : "hover:bg-accent/40",
      )}
    >
      {onToggleCheck && (
        <div className="flex shrink-0 items-center pl-2.5">
          <InboxSelectCheckbox checked={!!checked} ariaLabel={`Select ${summary.title}`} onToggle={onToggleCheck} />
        </div>
      )}
      <button
        type="button"
        onClick={onSelect}
        data-triage-key={triageKey(item)}
        aria-current={selected ? "true" : undefined}
        className="grid min-w-0 flex-1 cursor-pointer grid-cols-[0.625rem_minmax(0,1fr)] items-start gap-x-2.5 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className={cn("mt-[6px] h-2 w-2 rounded-full", indicatorClass)} aria-hidden="true" />
        <span className="block min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn(PILL, category.className)}>{category.label}</span>
            <span className={cn("min-w-0 truncate text-xs", summary.unread ? "font-semibold text-foreground" : "font-medium text-muted-foreground")}>
              {summary.title}
            </span>
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
            {live && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-700/35 bg-emerald-700/10 px-1.5 py-px text-[10px] font-semibold text-emerald-700 dark:border-emerald-300/35 dark:bg-emerald-300/12 dark:text-emerald-300">
                <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-700 animate-pulse dark:bg-emerald-300" />
                Live
              </span>
            )}
            <span className="min-w-0 truncate font-medium text-foreground/80">{summary.agent}</span>
            <span className="shrink-0 opacity-50">·</span>
            <span className="shrink-0">{summary.time}</span>
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-1 pr-2">
        {onApprove && (
          <button
            type="button"
            data-testid="inbox-row-approve"
            aria-label={`Approve ${summary.title}`}
            disabled={approveDisabled}
            title={approveTitle}
            onClick={(event) => { event.stopPropagation(); if (!approveDisabled) onApprove(); }}
            className={cn(rowActionBtn, "border-primary/40 bg-background/90 text-primary hover:bg-primary/10")}
          >
            <Check className="size-3.5" aria-hidden="true" />
          </button>
        )}
        {retryable && (
          <button
            type="button"
            data-testid="inbox-row-retry"
            onClick={(event) => { event.stopPropagation(); if (!retryDisabled && !retrying) onRetry!(); }}
            disabled={retryDisabled}
            title={retryTitle}
            className="inline-flex min-h-9 items-center gap-1 rounded-md border border-destructive/40 bg-background/90 px-2 py-1 text-[10px] font-semibold text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7 sm:px-1.5 sm:py-0.5"
          >
            <RotateCcw className="size-3" aria-hidden="true" />
            {retrying ? "Retrying…" : retryLabel ?? "Retry"}
          </button>
        )}
        {onArchive && (
          <button
            type="button"
            data-testid="inbox-row-archive"
            aria-label={item.kind === "issue" ? `Archive ${summary.title}` : `Dismiss ${summary.title}`}
            disabled={archiveDisabled}
            title={archiveTitle}
            onClick={(event) => { event.stopPropagation(); if (!archiveDisabled) onArchive(); }}
            className={cn(rowActionBtn, "border-border bg-background/90 text-muted-foreground hover:bg-accent hover:text-foreground")}
          >
            <Archive className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </li>
  );
}

function DetailTop({ item }: { item: TriageItem }) {
  const category = CATEGORY[item.kind];
  const ref = item.kind === "issue" ? item.issue.identifier ?? item.issue.id.slice(0, 8) : item.kind === "approval" ? item.approval.id.slice(0, 8) : item.run.id.slice(0, 8);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className={cn(PILL, category.className)}>{category.label}</span>
      <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">{ref}</span>
    </div>
  );
}

/** Right pane: vertical flex column, scrolling body, action bar pinned at the bottom. */
function DetailPane({ shown, onBack, actionBar, children }: { shown: boolean; onBack: () => void; actionBar: ReactNode; children: ReactNode }) {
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

export function Inbox() {
  const lang = useCompanyLanguage();
  const { selectedCompanyId, canWrite = true, canAdmin = true } = useCompany();
  // [RBAC] 승인 결정·합류 승인은 관리자 이상(canAdmin), 실패 run 재시도는 쓰기 권한(canWrite) 필요 — Approvals 목록과 동일 기준.
  const adminRequiredTitle = L(lang, { en: "Admin or owner role required to decide approvals", ko: "승인 결정은 관리자 이상 권한이 필요합니다." });
  const joinAdminRequiredTitle = L(lang, { en: "Admin or owner role required to decide join requests", ko: "합류 요청 결정은 관리자 이상 권한이 필요합니다." });
  const writeRequiredTitle = L(lang, { en: "Member, admin, or owner role required to retry failed runs", ko: "실패한 실행 재시도는 멤버 이상 권한이 필요합니다." });
  const { setBreadcrumbs } = useBreadcrumbs();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [allCategoryFilter, setAllCategoryFilter] = useState<InboxCategoryFilter>("everything");
  const [telemetryFilter, setTelemetryFilter] = useState<TelemetryFilter>("none");
  const [allApprovalFilter, setAllApprovalFilter] = useState<InboxApprovalFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const { dismissed, dismiss, undismiss } = useDismissedInboxItems();
  const toast = useOptionalToast();
  const archiveToastSeqRef = useRef(0);

  const pathSegment = location.pathname.split("/").pop() ?? "recent";
  const tab: InboxTab = pathSegment === "all" || pathSegment === "unread" ? pathSegment : "recent";
  const issueLinkState = useMemo(
    () => createIssueDetailLocationState("Inbox", `${location.pathname}${location.search}${location.hash}`),
    [location.pathname, location.search, location.hash],
  );

  const { data: agents } = useQuery({ queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId, placeholderData: keepPreviousData });
  useEffect(() => { setBreadcrumbs([{ label: "Inbox" }]); }, [setBreadcrumbs]);
  useEffect(() => { saveLastInboxTab(tab); }, [tab]);

  const { data: approvals, isLoading: isApprovalsLoading, error: approvalsError } = useQuery({
    queryKey: queryKeys.approvals.list(selectedCompanyId!),
    queryFn: () => approvalsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    placeholderData: keepPreviousData,
  });

  const { data: joinRequests = [], isLoading: isJoinRequestsLoading } = useQuery({
    queryKey: queryKeys.access.joinRequests(selectedCompanyId!),
    queryFn: async () => {
      try { return await accessApi.listJoinRequests(selectedCompanyId!, "pending_approval"); }
      catch (err) { if (err instanceof ApiError && (err.status === 403 || err.status === 401)) return []; throw err; }
    },
    enabled: !!selectedCompanyId, retry: false, placeholderData: keepPreviousData,
  });

  const { data: dashboard, isLoading: isDashboardLoading } = useQuery({ queryKey: queryKeys.dashboard(selectedCompanyId!), queryFn: () => dashboardApi.summary(selectedCompanyId!), enabled: !!selectedCompanyId, placeholderData: keepPreviousData });

  // Bounded to active work items (same filter and cache key as Dashboard).
  const { data: issues, isLoading: isIssuesLoading } = useQuery({ queryKey: queryKeys.issues.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), queryFn: () => issuesApi.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), enabled: !!selectedCompanyId, placeholderData: keepPreviousData });
  const { data: touchedIssuesRaw = [], isLoading: isTouchedIssuesLoading } = useQuery({
    queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId!),
    queryFn: () => issuesApi.list(selectedCompanyId!, { touchedByUserId: "me", status: "backlog,todo,in_progress,in_review,blocked,done" }),
    enabled: !!selectedCompanyId, placeholderData: keepPreviousData,
  });

  const { isLoading: isRunsLoading, attentionItems, liveIssueIds, hasMore: attentionHasMore, loadingMore: attentionLoading, loadMore: loadMoreAttention } = useInboxHeartbeatData(selectedCompanyId);

  const [fadingOutIssues, setFadingOutIssues] = useState<Set<string>>(() => new Set());
  const [optimisticArchivedIds, setOptimisticArchivedIds] = useState<Set<string>>(() => new Set());
  const [bulkSelectedKeys, setBulkSelectedKeys] = useState<Set<string>>(() => new Set());
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const lastBulkKeyRef = useRef<string | null>(null);

  const touchedIssues = useMemo(() => getRecentTouchedIssues(touchedIssuesRaw), [touchedIssuesRaw]);
  const unreadTouchedIssues = useMemo(
    () => touchedIssues.filter((issue) => issue.isUnreadForMe && !optimisticArchivedIds.has(issue.id)),
    [touchedIssues, optimisticArchivedIds],
  );
  const issuesToRender = useMemo(
    () => (tab === "unread" ? unreadTouchedIssues : touchedIssues.filter((issue) => !optimisticArchivedIds.has(issue.id))),
    [tab, touchedIssues, unreadTouchedIssues, optimisticArchivedIds],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents ?? []) map.set(agent.id, agent.name);
    return map;
  }, [agents]);

  const issueById = useMemo(() => {
    const map = new Map<string, Issue>();
    for (const issue of issues ?? []) map.set(issue.id, issue);
    return map;
  }, [issues]);

  const failedRuns = useMemo(
    () =>
      attentionItems
        // Only failed/timed_out become red retryable rows (historical
        // behavior); cancelled stays in the attention contract but is not
        // shown as a failure.
        .filter(isFailedRunAttentionItem)
        .filter((r) => !dismissed.has(`run:${r.runId}`))
        .map((item) => attentionItemToRun(item, selectedCompanyId ?? "")),
    [attentionItems, dismissed, selectedCompanyId],
  );

  const approvalsToRender = useMemo(
    () =>
      getApprovalsForTab(approvals ?? [], tab, allApprovalFilter)
        // Locally archived approvals stay hidden until their status changes.
        .filter((approval) => !dismissed.has(archivedApprovalKey(approval))),
    [approvals, tab, allApprovalFilter, dismissed],
  );
  const showJoinRequestsCategory = allCategoryFilter === "everything" || allCategoryFilter === "join_requests";
  const showTouchedCategory = allCategoryFilter === "everything" || allCategoryFilter === "issues_i_touched";
  const showApprovalsCategory = allCategoryFilter === "everything" || allCategoryFilter === "approvals";
  const showFailedRunsCategory = allCategoryFilter === "everything" || allCategoryFilter === "failed_runs";
  const showAlertsCategory = allCategoryFilter === "everything" || allCategoryFilter === "alerts";
  const failedRunsForTab = useMemo(() => (tab === "all" && !showFailedRunsCategory ? [] : failedRuns), [failedRuns, tab, showFailedRunsCategory]);

  const workItemsToRender = useMemo(
    () =>
      getInboxWorkItems({
        issues: tab === "all" && !showTouchedCategory ? [] : issuesToRender,
        approvals: tab === "all" && !showApprovalsCategory ? [] : approvalsToRender,
        failedRuns: failedRunsForTab,
      }),
    [approvalsToRender, issuesToRender, showApprovalsCategory, showTouchedCategory, tab, failedRunsForTab],
  );

  // Telemetry-strip filter: narrows the triage list on any tab. Strip counts
  // keep using the unfiltered tab totals so operators can jump between filters.
  const telemetryFilteredItems = useMemo(() => {
    if (telemetryFilter === "approvals") return workItemsToRender.filter((item) => item.kind === "approval");
    if (telemetryFilter === "failed") return workItemsToRender.filter((item) => item.kind === "failed_run");
    if (telemetryFilter === "live") return workItemsToRender.filter((item) => item.kind === "issue" && liveIssueIds.has(item.issue.id));
    return workItemsToRender;
  }, [workItemsToRender, telemetryFilter, liveIssueIds]);

  const filteredTriageItems = useMemo(() => {
    if (!searchQuery.trim()) return telemetryFilteredItems;
    return telemetryFilteredItems.filter((item) => {
      if (item.kind === "issue") {
        return matchesInboxSearch([item.issue.title, item.issue.identifier, item.issue.id, agentById.get(item.issue.assigneeAgentId ?? "")], searchQuery);
      }
      if (item.kind === "approval") {
        return matchesInboxSearch([approvalLabel(item.approval.type, item.approval.payload, lang), item.approval.type, item.approval.id, agentById.get(item.approval.requestedByAgentId ?? "")], searchQuery);
      }
      const runIssueId = readIssueIdFromRun(item.run);
      const linkedIssue = runIssueId ? issueById.get(runIssueId) ?? null : null;
      return matchesInboxSearch([linkedIssue?.title ?? "Failed run", linkedIssue?.identifier, linkedIssue?.id, item.run.id, agentById.get(item.run.agentId)], searchQuery);
    });
  }, [telemetryFilteredItems, searchQuery, agentById, issueById, lang]);

  const agentName = (id: string | null) => {
    if (!id) return null;
    return agentById.get(id) ?? null;
  };

  const approveMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.approve(approvals!.find(a => a.id === id)!),
    onSuccess: (_approval, id) => { setActionError(null); queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) }); navigate(`/approvals/${id}?resolved=approved`); },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Failed to approve"),
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => approvalsApi.reject(approvals!.find(a => a.id === id)!),
    onSuccess: () => { setActionError(null); queryClient.invalidateQueries({ queryKey: queryKeys.approvals.list(selectedCompanyId!) }); },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Failed to reject"),
  });

  const approveJoinMutation = useMutation({
    mutationFn: (joinRequest: JoinRequest) => accessApi.approveJoinRequest(selectedCompanyId!, joinRequest.id),
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.access.joinRequests(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Failed to approve join request"),
  });

  const rejectJoinMutation = useMutation({
    mutationFn: (joinRequest: JoinRequest) => accessApi.rejectJoinRequest(selectedCompanyId!, joinRequest.id),
    onSuccess: () => {
      setActionError(null);
      queryClient.invalidateQueries({ queryKey: queryKeys.access.joinRequests(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId!) });
    },
    onError: (err) => setActionError(err instanceof Error ? err.message : "Failed to reject join request"),
  });

  const [retryingRunIds, setRetryingRunIds] = useState<Set<string>>(new Set());

  const retryRunMutation = useMutation({
    mutationFn: async (run: HeartbeatRun) => {
      const payload: Record<string, unknown> = {};
      const context = run.contextSnapshot as Record<string, unknown> | null;
      if (context) {
        if (typeof context.issueId === "string" && context.issueId) payload.issueId = context.issueId;
        if (typeof context.taskId === "string" && context.taskId) payload.taskId = context.taskId;
        if (typeof context.taskKey === "string" && context.taskKey) payload.taskKey = context.taskKey;
      }
      const result = await agentsApi.wakeup(run.agentId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "retry_failed_run",
        payload,
      });
      if (!("id" in result)) {
        throw new Error("Retry was skipped because the agent is not currently invokable.");
      }
      return { newRun: result, originalRun: run };
    },
    onMutate: (run) => {
      setRetryingRunIds((prev) => new Set(prev).add(run.id));
    },
    onSuccess: ({ newRun, originalRun }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(originalRun.companyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(originalRun.companyId, originalRun.agentId) });
      if (newRun.agentId !== originalRun.agentId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.heartbeats(originalRun.companyId, newRun.agentId) });
      }
      navigate(`/agents/${newRun.agentId}/runs/${newRun.id}`);
    },
    onSettled: (_data, _error, run) => {
      if (!run) return;
      setRetryingRunIds((prev) => {
        const next = new Set(prev);
        next.delete(run.id);
        return next;
      });
    },
  });

  const invalidateInboxIssueQueries = () => {
    if (!selectedCompanyId) return;
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.listUnreadTouchedByMe(selectedCompanyId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId) });
  };

  const markIssuesReadInCache = (issueIds: readonly string[]) => {
    if (!selectedCompanyId || issueIds.length === 0) return;
    const idSet = new Set(issueIds);
    queryClient.setQueryData<Issue[]>(queryKeys.issues.listTouchedByMe(selectedCompanyId), (prev) =>
      prev ? prev.map((issue) => (idSet.has(issue.id) ? { ...issue, isUnreadForMe: false } : issue)) : prev,
    );
  };

  const rollbackOptimisticIssues = (issueIds: readonly string[], err: unknown) => {
    updateIdSet(setOptimisticArchivedIds, issueIds, false);
    updateIdSet(setFadingOutIssues, issueIds, false);
    const message = err instanceof Error ? err.message : "Could not archive inbox item.";
    setActionError(message);
    toast?.pushToast({ title: "Failed to archive item", body: message, tone: "error" });
  };

  const markReadMutation = useMutation({
    mutationFn: (id: string) => issuesApi.markRead(id),
    onMutate: (id) => { updateIdSet(setOptimisticArchivedIds, [id], true); updateIdSet(setFadingOutIssues, [id], true); },
    onSuccess: (_data, id) => { markIssuesReadInCache([id]); updateIdSet(setOptimisticArchivedIds, [id], false); invalidateInboxIssueQueries(); },
    onError: (err, id) => rollbackOptimisticIssues([id], err),
    onSettled: (_data, _error, id) => { setTimeout(() => updateIdSet(setFadingOutIssues, [id], false), 300); },
  });

  const markAllReadMutation = useMutation({
    mutationFn: async (issueIds: string[]) => { await Promise.all(issueIds.map((issueId) => issuesApi.markRead(issueId))); },
    onMutate: (issueIds) => { updateIdSet(setOptimisticArchivedIds, issueIds, true); updateIdSet(setFadingOutIssues, issueIds, true); },
    onSuccess: (_data, issueIds) => { markIssuesReadInCache(issueIds); updateIdSet(setOptimisticArchivedIds, issueIds, false); invalidateInboxIssueQueries(); },
    onError: (err, issueIds) => rollbackOptimisticIssues(issueIds, err),
    onSettled: (_data, _error, issueIds) => { setTimeout(() => updateIdSet(setFadingOutIssues, issueIds, false), 300); },
  });

  // ---- Master-detail selection ------------------------------------------------
  // `pickedKey` is the row the operator chose (click or j/k). Below lg the
  // list and detail stack, so the detail only replaces the list once a row is
  // picked. From lg up the first row is previewed by default.
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousSelectedKeyRef = useRef<string | null>(null);

  const triageItems = filteredTriageItems;
  const triageKeys = useMemo(() => triageItems.map(triageKey), [triageItems]);
  const pickedIndex = pickedKey ? triageKeys.indexOf(pickedKey) : -1;
  const selectedIndex = triageItems.length > 0 ? (pickedIndex >= 0 ? pickedIndex : 0) : -1;
  const selectedItem = selectedIndex >= 0 ? triageItems[selectedIndex] : null;
  const selectedKey = selectedItem ? triageKeys[selectedIndex] : null;
  const mobileDetail = pickedIndex >= 0;

  useEffect(() => {
    const previousKey = previousSelectedKeyRef.current;
    previousSelectedKeyRef.current = selectedKey;
    // The auto-assigned first row (initial mount, first data) is already at the top of the list;
    // a synchronous scrollIntoView there only forces a layout on the hottest render path.
    if (!selectedKey || previousKey === null) return;
    listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  // After an action drains the current row, move to the next one so the queue
  // keeps flowing (falls back to the previous row at the end of the list).
  const advanceFrom = (index: number) => {
    const rest = triageKeys.filter((_, i) => i !== index);
    setPickedKey(rest.length ? rest[Math.min(index, rest.length - 1)] : null);
  };

  const approveItem = (item: TriageItem) => {
    if (!canAdmin || item.kind !== "approval" || !isDecidableApproval(item.approval)) return;
    approveMutation.mutate(item.approval.id);
  };

  const dismissWithUndo = (dismissKey: string, body?: string) => {
    try {
      dismiss(dismissKey);
    } catch (err) {
      undismiss(dismissKey);
      const message = err instanceof Error ? err.message : "Could not dismiss inbox item.";
      setActionError(message);
      toast?.pushToast({ title: "Failed to dismiss item", body: message, tone: "error" });
      return;
    }
    toast?.pushToast({
      title: "Archived",
      body,
      dedupeKey: `inbox-archive:${dismissKey}:${++archiveToastSeqRef.current}`,
      action: { label: "Undo", onClick: () => undismiss(dismissKey) },
    });
  };

  const archiveItem = (item: TriageItem, index: number) => {
    if (item.kind === "issue") {
      if (!item.issue.isUnreadForMe || fadingOutIssues.has(item.issue.id)) return;
      markReadMutation.mutate(item.issue.id);
    } else if (item.kind === "failed_run") {
      dismissWithUndo(`run:${item.run.id}`, summarizeItem(item, lang, agentName, issueById).title);
    } else {
      dismissWithUndo(archivedApprovalKey(item.approval), approvalLabel(item.approval.type, item.approval.payload, lang));
    }
    advanceFrom(index);
  };

  const openItem = (item: TriageItem) => {
    const { detailTo } = summarizeItem(item, lang, agentName, issueById);
    if (item.kind === "issue") navigate(detailTo, { state: issueLinkState });
    else navigate(detailTo);
  };

  const retryItem = (item: TriageItem): boolean => {
    if (item.kind !== "failed_run" || !canWrite || retryingRunIds.has(item.run.id)) return false;
    retryRunMutation.mutate(item.run);
    return true;
  };

  const canBulkSelect = canWrite !== false;
  const activeBulkKeys = useMemo(() => {
    if (!canBulkSelect || bulkSelectedKeys.size === 0) return new Set<string>();
    const visible = new Set(triageKeys);
    const next = new Set<string>();
    for (const key of bulkSelectedKeys) if (visible.has(key)) next.add(key);
    return next;
  }, [canBulkSelect, bulkSelectedKeys, triageKeys]);

  const selectedBulkItems = useMemo(
    () => triageItems.filter((item) => activeBulkKeys.has(triageKey(item))),
    [triageItems, activeBulkKeys],
  );
  const bulkArchiveableItems = useMemo(
    () => selectedBulkItems.filter((item) => item.kind !== "issue" || (item.issue.isUnreadForMe && !fadingOutIssues.has(item.issue.id))),
    [selectedBulkItems, fadingOutIssues],
  );
  const bulkUnreadIssues = useMemo(
    () => selectedBulkItems.filter((item): item is Extract<TriageItem, { kind: "issue" }> => item.kind === "issue" && !!item.issue.isUnreadForMe && !fadingOutIssues.has(item.issue.id)),
    [selectedBulkItems, fadingOutIssues],
  );
  const allVisibleSelected = triageKeys.length > 0 && activeBulkKeys.size === triageKeys.length;
  const someVisibleSelected = activeBulkKeys.size > 0 && !allVisibleSelected;

  const clearBulkSelection = () => { setBulkSelectedKeys(new Set()); lastBulkKeyRef.current = null; setBulkError(null); };
  const toggleBulkKey = (key: string, shiftKey: boolean) => {
    if (!canBulkSelect) return;
    setBulkSelectedKeys((prev) => {
      if (shiftKey && lastBulkKeyRef.current) return selectInboxRange(triageKeys, lastBulkKeyRef.current, key, prev);
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    lastBulkKeyRef.current = key;
  };
  const toggleSelectAll = () => {
    if (!canBulkSelect) return;
    if (allVisibleSelected) clearBulkSelection();
    else { setBulkSelectedKeys(new Set(triageKeys)); lastBulkKeyRef.current = triageKeys[triageKeys.length - 1] ?? null; }
  };

  const runBulkAction = async (mode: "archive" | "mark_read") => {
    const targets = mode === "archive" ? bulkArchiveableItems : bulkUnreadIssues;
    if (!canBulkSelect || bulkPending || targets.length === 0) return;
    setBulkPending(true);
    setBulkError(null);
    const issueIds = targets.filter((i): i is Extract<TriageItem, { kind: "issue" }> => i.kind === "issue").map((i) => i.issue.id);
    updateIdSet(setOptimisticArchivedIds, issueIds, true);
    updateIdSet(setFadingOutIssues, issueIds, true);
    const dismissedKeys: string[] = [];
    try {
      const { succeeded, failed } = await runBoundedSettled(targets, async (item) => {
        if (item.kind === "issue") { await issuesApi.markRead(item.issue.id); return; }
        const key = item.kind === "failed_run" ? `run:${item.run.id}` : archivedApprovalKey(item.approval);
        dismiss(key);
        dismissedKeys.push(key);
      });
      const okIssueIds = succeeded.filter((i): i is Extract<TriageItem, { kind: "issue" }> => i.kind === "issue").map((i) => i.issue.id);
      const badIssueIds = failed.map((f) => f.item).filter((i): i is Extract<TriageItem, { kind: "issue" }> => i.kind === "issue").map((i) => i.issue.id);
      updateIdSet(setOptimisticArchivedIds, [...okIssueIds, ...badIssueIds], false);
      updateIdSet(setFadingOutIssues, [...okIssueIds, ...badIssueIds], false);
      if (okIssueIds.length > 0) { markIssuesReadInCache(okIssueIds); invalidateInboxIssueQueries(); }
      const okKeys = new Set(succeeded.map(triageKey));
      if (okKeys.size > 0) setBulkSelectedKeys((prev) => new Set([...prev].filter((k) => !okKeys.has(k))));
      const past = mode === "archive" ? "Archived" : "Marked read";
      const verb = mode === "archive" ? "archive" : "mark read";
      if (failed.length > 0) {
        const msg = succeeded.length > 0 ? `${past} ${succeeded.length}, ${failed.length} failed` : `Failed to ${verb} ${failed.length} item${failed.length === 1 ? "" : "s"}`;
        setBulkError(msg);
        toast?.pushToast({ title: msg, body: failed[0]?.reason instanceof Error ? failed[0].reason.message : undefined, tone: succeeded.length > 0 ? "warn" : "error" });
      } else if (dismissedKeys.length > 0) {
        toast?.pushToast({
          title: `Archived ${succeeded.length} item${succeeded.length === 1 ? "" : "s"}`,
          dedupeKey: `inbox-bulk-archive:${++archiveToastSeqRef.current}`,
          action: { label: "Undo", onClick: () => dismissedKeys.forEach(undismiss) },
        });
      } else if (succeeded.length > 0) {
        toast?.pushToast({ title: `${past} ${succeeded.length} item${succeeded.length === 1 ? "" : "s"}`, tone: "success" });
      }
    } finally {
      setBulkPending(false);
    }
  };

  const selectFilterSlot = (slot: InboxFilterSlot) => {
    if (slot === 1) { setTelemetryFilter("none"); navigate("/inbox/recent"); }
    else if (slot === 2) { setTelemetryFilter("none"); navigate("/inbox/unread"); }
    else if (slot === 3) { setTelemetryFilter("none"); navigate("/inbox/all"); }
    else { setTelemetryFilter("approvals"); }
  };

  useInboxTriageShortcuts({
    keys: triageKeys, items: triageItems, selectedKey, selectedIndex,
    hasBulkSelection: activeBulkKeys.size > 0, hasPickedItem: pickedKey !== null,
    onSelectKey: setPickedKey, onSelectFilterSlot: selectFilterSlot,
    onApprove: approveItem, onArchive: archiveItem, onOpen: openItem, onRetry: retryItem,
    onClearBulkSelection: clearBulkSelection, onClearPickedItem: () => setPickedKey(null),
  });

  if (!selectedCompanyId) {
    return <EmptyState icon={InboxIcon} message="Select a company to view inbox." />;
  }

  const hasRunFailures = failedRuns.length > 0;
  const showAggregateAgentError = !!dashboard && dashboard.agents.error > 0 && !hasRunFailures && !dismissed.has("alert:agent-errors");
  const showBudgetAlert =
    !!dashboard &&
    dashboard.costs.monthBudgetCents > 0 &&
    dashboard.costs.monthUtilizationPercent >= 80 &&
    !dismissed.has("alert:budget");
  const hasAlerts = showAggregateAgentError || showBudgetAlert;
  const hasJoinRequests = joinRequests.length > 0;
  const joinsOnlyView = telemetryFilter === "joins";
  const alertsOnlyView = telemetryFilter === "alerts";
  const showWorkItemsSection =
    !joinsOnlyView && !alertsOnlyView &&
    shouldShowHeartbeatLoadMoreSection(workItemsToRender.length, attentionHasMore, tab, showFailedRunsCategory);
  const showJoinRequestsSection = joinsOnlyView
    ? hasJoinRequests
    : !alertsOnlyView && (tab === "all" ? showJoinRequestsCategory && hasJoinRequests : tab === "unread" && hasJoinRequests);
  const showAlertsSection = alertsOnlyView
    ? hasAlerts
    : !joinsOnlyView && shouldShowInboxSection({
      tab,
      hasItems: hasAlerts,
      showOnRecent: hasAlerts,
      showOnUnread: hasAlerts,
      showOnAll: showAlertsCategory && hasAlerts,
    });

  const visibleSections = [showAlertsSection ? "alerts" : null, showJoinRequestsSection ? "join_requests" : null, showWorkItemsSection ? "work_items" : null].filter((key): key is SectionKey => key !== null);
  const allLoaded = !isJoinRequestsLoading && !isApprovalsLoading && !isDashboardLoading && !isIssuesLoading && !isTouchedIssuesLoading && !isRunsLoading;
  const showSeparatorBefore = (key: SectionKey) => visibleSections.indexOf(key) > 0;
  const unreadIssueIds = unreadTouchedIssues.filter((issue) => !fadingOutIssues.has(issue.id)).map((issue) => issue.id);
  const canMarkAllRead = unreadIssueIds.length > 0;

  const summaries = new Map<string, TriageSummary>();
  for (const item of triageItems) {
    summaries.set(triageKey(item), summarizeItem(item, lang, agentName, issueById));
  }

  const detailActionBar = (() => {
    const item = selectedItem;
    if (!item) return null;
    const approvalPending = approveMutation.isPending || rejectMutation.isPending;
    const nodes: ReactNode[] = [];
    if (item.kind === "approval" && isDecidableApproval(item.approval)) {
      nodes.push(
        <Button key="approve" type="button" size="xs" onClick={() => approveItem(item)} disabled={!canAdmin || approvalPending} title={!canAdmin ? adminRequiredTitle : undefined} className="disabled:cursor-not-allowed disabled:opacity-50" data-testid="inbox-approve">
          Approve<span className="ml-1.5 font-mono text-[10px] opacity-70">a</span>
        </Button>,
        <Button key="reject" type="button" size="xs" variant="outline" className="border-red-500/40 text-red-700 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-300 dark:hover:text-red-200" onClick={() => { if (!canAdmin) return; rejectMutation.mutate(item.approval.id); advanceFrom(selectedIndex); }} disabled={!canAdmin || approvalPending} title={!canAdmin ? adminRequiredTitle : undefined}>
          Reject
        </Button>,
      );
    }
    if (item.kind === "failed_run") {
      const retrying = retryingRunIds.has(item.run.id);
      nodes.push(
        <Button key="retry" type="button" size="xs" variant="outline" onClick={() => { if (!canWrite) return; retryRunMutation.mutate(item.run); }} disabled={!canWrite || retrying} title={!canWrite ? writeRequiredTitle : undefined} className="disabled:cursor-not-allowed disabled:opacity-50">
          <RotateCcw className="size-3" />
          {retrying ? "Retrying…" : "Retry"}
        </Button>,
      );
    }
    const archiveDisabled = item.kind === "issue" && (!item.issue.isUnreadForMe || fadingOutIssues.has(item.issue.id) || markReadMutation.isPending);
    const archiveTitle = item.kind === "issue"
      ? item.issue.isUnreadForMe ? "Archive (marks this issue as read)" : "Already read"
      : "Archive (dismiss from inbox)";
    nodes.push(
      <Button key="archive" type="button" size="xs" variant="outline" onClick={() => archiveItem(item, selectedIndex)} disabled={archiveDisabled} title={archiveTitle} data-testid="inbox-archive">
        Archive<span className="ml-1.5 font-mono text-[10px] opacity-70">e</span>
      </Button>,
    );
    nodes.push(
      <span key="spacer" className="flex-1" />,
      <Button key="open" asChild size="xs" variant="outline">
        {item.kind === "issue" ? (
          <Link to={summaries.get(selectedKey!)!.detailTo} state={issueLinkState}>Open detail</Link>
        ) : (
          <Link to={summaries.get(selectedKey!)!.detailTo}>Open detail</Link>
        )}
      </Button>,
    );
    return nodes;
  })();

  const renderDetailBody = () => {
    const item = selectedItem;
    if (!item) {
      return (
        <div className="flex h-full min-h-40 flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-slate-300/90 px-4 py-8 text-center dark:border-white/[0.12]">
          <p className="text-sm font-medium">Nothing to preview</p>
          <p className="text-xs text-muted-foreground">Pick an item from the list to see its full context here.</p>
        </div>
      );
    }
    const summary = summaries.get(selectedKey!)!;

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
          <h2 className="text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">{summary.title}</h2>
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
              <h4 className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">Decision note</h4>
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
          <h2 className="text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">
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
              <h4 className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">Work item description</h4>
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
        <h2 className="text-[15px] font-bold leading-snug [overflow-wrap:anywhere]">{issue.title}</h2>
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
          <h4 className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">Description</h4>
          {description ? (
            <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{clampText(description, MAX_DESCRIPTION_CHARS)}</p>
          ) : (
            <p className="text-sm text-muted-foreground">No description.</p>
          )}
        </div>
      </div>
    );
  };

  const tabLabel = tab === "recent" ? "Recent" : tab === "unread" ? "Unread" : "All";
  const alertCount = (showAggregateAgentError ? 1 : 0) + (showBudgetAlert ? 1 : 0);
  const toggleTelemetryFilter = (key: TelemetryFilter) => {
    setTelemetryFilter((current) => (current === key ? "none" : key));
  };
  const inboxTelemetry: {
    label: string;
    value: number;
    dot: string;
    title: string;
    active: boolean;
    onToggle: () => void;
  }[] = [
    {
      label: "Items", value: workItemsToRender.length, dot: "bg-blue-500 dark:bg-[var(--pw-cobalt)]", title: "All work items (reset filters)",
      active: telemetryFilter === "none", onToggle: () => { setTelemetryFilter("none"); setAllCategoryFilter("everything"); setSearchQuery(""); },
    },
    {
      label: "Unread", value: unreadIssueIds.length, dot: "bg-blue-500 dark:bg-[var(--pw-cobalt)]", title: "Unread issues",
      active: tab === "unread", onToggle: () => navigate(tab === "unread" ? "/inbox/recent" : "/inbox/unread"),
    },
    {
      label: "Approvals", value: approvalsToRender.length, dot: "bg-amber-500 dark:bg-[#f59e0b]", title: "Approvals only",
      active: telemetryFilter === "approvals", onToggle: () => toggleTelemetryFilter("approvals"),
    },
    {
      label: "Failed", value: failedRunsForTab.length, dot: "bg-rose-500 dark:bg-[#f43f5e]", title: "Failed runs only",
      active: telemetryFilter === "failed", onToggle: () => toggleTelemetryFilter("failed"),
    },
    {
      label: "Joins", value: joinRequests.length, dot: "bg-emerald-700 dark:bg-emerald-300", title: "Join requests only",
      active: telemetryFilter === "joins", onToggle: () => toggleTelemetryFilter("joins"),
    },
    {
      label: "Alerts", value: alertCount, dot: "bg-amber-500 dark:bg-[#f59e0b]", title: "Alerts only",
      active: telemetryFilter === "alerts", onToggle: () => toggleTelemetryFilter("alerts"),
    },
    {
      label: "Live", value: liveIssueIds.size, dot: "bg-emerald-700 dark:bg-emerald-300", title: "Issues with live runs",
      active: telemetryFilter === "live", onToggle: () => toggleTelemetryFilter("live"),
    },
  ];

  return (
    <div className="space-y-2 tabular-nums" data-pw-number-shortcuts="page">
      <div className={STRIP_CLASS} role="group" aria-label="Inbox telemetry">
        <span className="cockpit-cell shrink-0"><InboxIcon className="h-3.5 w-3.5" aria-hidden /><span className="uppercase tracking-wide">Inbox</span></span>
        {inboxTelemetry.map((cell) => (
          <button
            key={cell.label}
            type="button"
            data-testid={`inbox-telemetry-${cell.label.toLowerCase()}`}
            aria-pressed={cell.active}
            title={cell.title}
            onClick={cell.onToggle}
            className={cn(
              "cockpit-cell min-w-[5.5rem] flex-1 cursor-pointer justify-center rounded-md transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
              cell.active && "border-primary/60 bg-primary/10 text-foreground ring-1 ring-inset ring-primary/40",
            )}
          >
            <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", cell.dot)} /><span className="truncate uppercase tracking-wide">{cell.label}</span><b className="ml-1 font-mono">{cell.value}</b>
          </button>
        ))}
      </div>

      <div className={TOOLBAR_CLASS}>
        <Tabs value={tab} onValueChange={(value) => navigate(`/inbox/${value}`)}>
          <PageTabBar
            items={[
              { value: "recent", label: "Recent" }, { value: "unread", label: "Unread" }, { value: "all", label: "All" },
            ]}
          />
        </Tabs>
        {canMarkAllRead && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 shrink-0"
            onClick={() => markAllReadMutation.mutate(unreadIssueIds)}
            disabled={markAllReadMutation.isPending}
          >
            {markAllReadMutation.isPending ? "Marking…" : "Mark all as read"}
          </Button>
        )}
        <span className="flex-1" />
        <InboxQuickSearch
          value={searchQuery}
          onChange={setSearchQuery}
          matchCount={filteredTriageItems.length}
          totalCount={telemetryFilteredItems.length}
        />
        {tab === "all" && (
          <div className="flex shrink-0 items-center gap-1.5">
            <Select value={allCategoryFilter} onValueChange={(value) => setAllCategoryFilter(value as InboxCategoryFilter)}>
              <SelectTrigger className="h-7 w-[160px] text-xs" aria-label="인박스 카테고리 필터">
                <SelectValue placeholder="Category" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="everything">All categories</SelectItem>
                <SelectItem value="issues_i_touched">My recent work</SelectItem>
                <SelectItem value="join_requests">Join requests</SelectItem>
                <SelectItem value="approvals">Approvals</SelectItem>
                <SelectItem value="failed_runs">Failed runs</SelectItem>
                <SelectItem value="alerts">Alerts</SelectItem>
              </SelectContent>
            </Select>
            {showApprovalsCategory && (
              <Select value={allApprovalFilter} onValueChange={(value) => setAllApprovalFilter(value as InboxApprovalFilter)}>
                <SelectTrigger className="h-7 w-[160px] text-xs" aria-label="승인 상태 필터">
                  <SelectValue placeholder="Approval status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All approval statuses</SelectItem>
                  <SelectItem value="actionable">Needs action</SelectItem>
                  <SelectItem value="resolved">Resolved</SelectItem>
                </SelectContent>
              </Select>
            )}
          </div>
        )}
      </div>

      {approvalsError && <p className="text-sm text-destructive" role="alert">{approvalsError.message}</p>}
      {actionError && <p className="text-sm text-destructive" role="alert">{actionError}</p>}

      {!allLoaded && visibleSections.length === 0 && (
        <PageSkeleton variant="inbox" />
      )}

      {allLoaded && visibleSections.length === 0 && (
        <EmptyState
          icon={InboxIcon}
          message={
            tab === "unread"
              ? "No new inbox items."
              : tab === "recent"
                ? "No recent inbox items."
                : "No inbox items match these filters."
          }
        />
      )}

      {showWorkItemsSection && (
        <>
          {showSeparatorBefore("work_items") && <Separator />}
          <div>
            <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500 dark:text-[#8b97ad]">Work Items</h3>
            {/* Balanced widescreen master-detail triage: 46/54 at lg, 48/52 at xl, stacked below lg. */}
            <div
              data-testid="inbox-triage"
              className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(340px,46%)_minmax(0,54%)] lg:items-start xl:grid-cols-[minmax(400px,48%)_minmax(0,52%)]"
            >
              <div
                ref={listRef}
                className={cn(
                  TACTILE_SURFACE,
                  "min-w-0 overflow-hidden lg:h-[calc(100dvh-5.75rem)] lg:overflow-y-auto",
                  mobileDetail ? "hidden lg:block" : "block",
                )}
              >
                <div className="sticky top-0 z-[1] flex items-center justify-between gap-3 border-b border-slate-200/80 bg-slate-50/95 px-3.5 py-2 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-slate-500 backdrop-blur dark:border-white/[0.06] dark:bg-[#090c12]/95 dark:text-[#8b97ad]">
                  <span className="flex items-center gap-2">
                    {canBulkSelect && triageItems.length > 0 && (
                      <InboxSelectCheckbox
                        checked={allVisibleSelected ? true : someVisibleSelected ? "mixed" : false}
                        ariaLabel={allVisibleSelected ? "Deselect all visible inbox items" : "Select all visible inbox items"}
                        testId="inbox-select-all"
                        onToggle={() => toggleSelectAll()}
                      />
                    )}
                    <span>{triageItems.length} item{triageItems.length === 1 ? "" : "s"} · {tabLabel}</span>
                  </span>
                  {selectedKey && <span className="hidden font-mono normal-case tracking-normal text-slate-700 dark:text-[#cbd5e1] lg:inline">{selectedIndex + 1} / {triageItems.length}</span>}
                </div>
                {triageItems.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-sm text-muted-foreground">
                    <p>{searchQuery.trim() ? "No matching inbox items." : "No items in this view."}</p>
                    {searchQuery.trim() && (
                      <Button type="button" variant="outline" size="xs" onClick={() => setSearchQuery("")}>Clear filter</Button>
                    )}
                  </div>
                ) : (
                  <ul>
                    {triageItems.map((item, idx) => {
                      const key = triageKey(item);
                      const retryRun = item.kind === "failed_run" ? item.run : null;
                      const decidableApproval = item.kind === "approval" && isDecidableApproval(item.approval);
                      const rowArchiveDisabled = item.kind === "issue" && (!item.issue.isUnreadForMe || fadingOutIssues.has(item.issue.id) || markReadMutation.isPending);
                      return (
                        <TriageListRow
                          key={key}
                          item={item}
                          summary={summaries.get(key)!}
                          selected={key === selectedKey}
                          checked={activeBulkKeys.has(key)}
                          live={item.kind === "issue" && liveIssueIds.has(item.issue.id)}
                          onSelect={() => setPickedKey(key)}
                          onToggleCheck={canBulkSelect ? (shiftKey) => toggleBulkKey(key, shiftKey) : undefined}
                          onApprove={decidableApproval ? () => approveItem(item) : undefined}
                          approveDisabled={!canAdmin || approveMutation.isPending || rejectMutation.isPending}
                          approveTitle={!canAdmin ? adminRequiredTitle : "Approve"}
                          onRetry={retryRun ? () => retryRunMutation.mutate(retryRun) : undefined}
                          retryDisabled={!canWrite || (retryRun !== null && retryingRunIds.has(retryRun.id))}
                          retrying={retryRun !== null && retryingRunIds.has(retryRun.id)}
                          retryTitle={!canWrite ? writeRequiredTitle : undefined}
                          retryLabel={L(lang, { en: "Retry", ko: "재시도" })}
                          onArchive={() => archiveItem(item, idx)}
                          archiveDisabled={rowArchiveDisabled}
                          archiveTitle={item.kind === "issue" ? (item.issue.isUnreadForMe ? "Archive (mark read)" : "Already read") : "Dismiss from inbox"}
                        />
                      );
                    })}
                  </ul>
                )}
                {attentionHasMore && (
                  <div className="border-t border-slate-200/80 px-3 py-2 text-center dark:border-white/[0.06]">
                    <Button type="button" variant="outline" size="xs" onClick={() => void loadMoreAttention()} disabled={attentionLoading}>
                      {attentionLoading ? "Loading…" : "Load more"}
                    </Button>
                  </div>
                )}
                <div className="hidden flex-wrap items-center gap-1.5 border-t border-slate-200/80 bg-slate-50/95 px-3.5 py-2 text-[11px] text-slate-500 dark:border-white/[0.06] dark:bg-[#090c12]/95 dark:text-[#8b97ad] lg:flex" data-testid="inbox-keyboard-hints">
                  <Kbd>1–4</Kbd><span>tabs</span><span aria-hidden="true">·</span>
                  <Kbd>j</Kbd><Kbd>k</Kbd><span>nav</span><span aria-hidden="true">·</span>
                  <Kbd>o</Kbd><span>open</span><span aria-hidden="true">·</span>
                  <Kbd>a</Kbd><span>approve</span><span aria-hidden="true">·</span>
                  <Kbd>r</Kbd><span>retry</span><span aria-hidden="true">·</span>
                  <Kbd>e</Kbd><span>archive</span><span aria-hidden="true">·</span>
                  <Kbd>Esc</Kbd><span>clear</span><span aria-hidden="true">·</span>
                  <Kbd>/</Kbd><span>filter</span>
                </div>
              </div>

              <DetailPane shown={mobileDetail} onBack={() => setPickedKey(null)} actionBar={detailActionBar}>
                {renderDetailBody()}
              </DetailPane>
            </div>
          </div>
        </>
      )}

      {showJoinRequestsSection && (
        <>
          {showSeparatorBefore("join_requests") && <Separator />}
          <div>
            <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-500 dark:text-[#8b97ad]">
              Join Requests
            </h3>
            <div className="grid gap-3">
              {joinRequests.map((joinRequest) => (
                <div key={joinRequest.id} id={`join-request-${joinRequest.id}`} className={cn(TACTILE_SURFACE, "p-4")}>
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <div className="space-y-1">
                      <p className="text-sm font-medium">
                        {joinRequest.requestType === "human"
                          ? "Human join request"
                          : `Agent join request${joinRequest.agentName ? `: ${joinRequest.agentName}` : ""}`}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        requested {timeAgo(joinRequest.createdAt)} from IP {joinRequest.requestIp}
                      </p>
                      {joinRequest.requestEmailSnapshot && (
                        <p className="text-xs text-muted-foreground">
                          email: {joinRequest.requestEmailSnapshot}
                        </p>
                      )}
                      {joinRequest.adapterType && (
                        <p className="text-xs text-muted-foreground">adapter: {joinRequest.adapterType}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button type="button" size="sm" variant="outline" disabled={!canAdmin || approveJoinMutation.isPending || rejectJoinMutation.isPending} title={!canAdmin ? joinAdminRequiredTitle : undefined} className="disabled:cursor-not-allowed disabled:opacity-50" onClick={() => { if (!canAdmin) return; rejectJoinMutation.mutate(joinRequest); }}>
                        {L(lang, { en: "Reject", ko: "거절" })}
                      </Button>
                      <Button type="button" size="sm" disabled={!canAdmin || approveJoinMutation.isPending || rejectJoinMutation.isPending} title={!canAdmin ? joinAdminRequiredTitle : undefined} className="disabled:cursor-not-allowed disabled:opacity-50" onClick={() => { if (!canAdmin) return; approveJoinMutation.mutate(joinRequest); }}>
                        {L(lang, { en: "Approve", ko: "승인" })}
                      </Button>
                    </div>
                  </div>
                  <HumanReviewPacket packet={{
                    schemaVersion: "human-review-v1",
                    decisionSubject: `${joinRequest.requestType === "human" ? joinRequest.requestEmailSnapshot ?? "사용자" : joinRequest.agentName ?? "Agent"}의 회사 합류를 승인할까요?`,
                    evidence: [{ label: "합류 요청 원본", href: `/inbox#join-request-${joinRequest.id}`, location: `Join Requests > ${joinRequest.id}`, description: `요청 IP ${joinRequest.requestIp}, 요청 시각 ${new Date(joinRequest.createdAt).toLocaleString()}` }],
                    interpretation: joinRequest.requestType === "human" ? "표시된 사용자를 회사 구성원으로 추가하는 요청입니다." : `${joinRequest.adapterType ?? "지정되지 않은"} Adapter를 사용하는 Agent를 회사에 추가하는 요청입니다.`,
                    impact: { ifApproved: "초대 기본값에 따른 회사 구성원 또는 Agent 권한이 활성화됩니다.", ifRejected: "이 요청으로는 회사에 합류하거나 권한을 받을 수 없습니다.", ifWrong: "신뢰하지 않는 사용자나 Agent가 회사 데이터와 업무에 접근할 수 있습니다." },
                    unresolvedFacts: joinRequest.capabilities ? [] : ["요청한 세부 기능 권한이 명시되지 않았습니다."], questions: ["요청자 신원, 초대 경로, Adapter와 부여될 기본 권한을 확인했습니까?"],
                    recommendedNextStep: "요청 신원과 출처, 부여될 권한을 대조한 뒤 승인하거나 거절하세요.", requiredReviewer: "회사 접근 권한 관리자",
                  }} />
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {showAlertsSection && (
        <>
          {showSeparatorBefore("alerts") && <Separator />}
          <div>
            <h3 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Alerts</h3>
            <div className={cn(TACTILE_SURFACE, "divide-y divide-slate-200/75 overflow-hidden dark:divide-white/[0.06]")} aria-live="polite">
              {showAggregateAgentError && (
                <InboxAlertRow to="/agents" tone="error" onDismiss={() => dismissWithUndo("alert:agent-errors", "Agent errors alert")}>
                  <span className="font-semibold tabular-nums">{dashboard!.agents.error}</span> {dashboard!.agents.error === 1 ? "agent has" : "agents have"} errors
                </InboxAlertRow>
              )}
              {showBudgetAlert && (
                <InboxAlertRow to="/costs" tone="warn" onDismiss={() => dismissWithUndo("alert:budget", "Budget utilization alert")}>
                  Budget at <span className="font-semibold tabular-nums">{dashboard!.costs.monthUtilizationPercent}%</span> utilization this month
                </InboxAlertRow>
              )}
            </div>
          </div>
        </>
      )}

      <InboxBulkBar
        selectedCount={activeBulkKeys.size} archiveableCount={bulkArchiveableItems.length}
        unreadIssueCount={bulkUnreadIssues.length} canWrite={canWrite} isPending={bulkPending} errorMessage={bulkError}
        onArchiveSelected={() => void runBulkAction("archive")}
        onMarkReadSelected={() => void runBulkAction("mark_read")}
        onClear={clearBulkSelection}
      />
    </div>
  );
}
