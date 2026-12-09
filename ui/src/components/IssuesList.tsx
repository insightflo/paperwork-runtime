import { lazy, Suspense, useEffect, useMemo, useState, useCallback, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { issuesApi } from "../api/issues";
import { authApi } from "../api/auth";
import { queryKeys } from "../lib/queryKeys";
import { formatDate, cn } from "../lib/utils";
import { timeAgo } from "../lib/timeAgo";
import { StatusIcon } from "./StatusIcon";
import { PriorityIcon } from "./PriorityIcon";
import { EmptyState } from "./EmptyState";
import { IssueRow } from "./IssueRow";
import { IssueAssigneePicker, IssuesBulkActionBar, useIssueBulkSelection } from "./IssuesBulkActionBar";
import { PageSkeleton } from "./PageSkeleton";
import { Button } from "@/components/ui/button";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from "@/components/ui/collapsible";
import { CircleDot, Plus, Filter, ArrowUpDown, Layers, Check, X, ChevronRight, List, Columns3, User, ChevronsDownUp, ChevronsUpDown, Minus, Rows3 } from "lucide-react";
import { useVirtualWindow } from "../hooks/useVirtualWindow";
import { EMPTY_ISSUES_FILTER_RESET, IssuesActiveFiltersBar, IssuesSearchInput, hasActiveIssuesFilters } from "./IssuesActiveFiltersBar";
import {
  applyFilters, arraysEqual, countActiveFilters, defaultViewState, getViewState, groupIssues,
  paperworkIssueStatusLabel, priorityOrder, quickFilterPresets, saveViewState, sortIssues,
  statusLabel, statusOrder, toggleAllCollapsedGroups, toggleInArray, type IssueViewState,
} from "./issuesListView";
import type { Issue } from "@paperwork/shared";

const KanbanBoard = lazy(() => import("./KanbanBoard").then((m) => ({ default: m.KanbanBoard })));
const FLAT_VIRTUAL_THRESHOLD = 80;

/* ── Component ── */

interface Agent { id: string; name: string; }
interface ProjectOption { id: string; name: string; }

interface IssuesListProps {
  issues: Issue[];
  isLoading?: boolean;
  error?: Error | null;
  agents?: Agent[];
  projects?: ProjectOption[];
  liveIssueIds?: Set<string>;
  projectId?: string;
  viewStateKey: string;
  issueLinkState?: unknown;
  initialAssignees?: string[];
  initialSearch?: string;
  onSearchChange?: (search: string) => void;
  /** Reports how many client-side filters narrow the rows (0 = none). */
  onFiltersChange?: (activeCount: number) => void;
  onUpdateIssue: (id: string, data: Record<string, unknown>) => void;
}

export function IssuesList({
  issues, isLoading, error, agents, projects, liveIssueIds, projectId, viewStateKey,
  issueLinkState, initialAssignees, initialSearch, onSearchChange, onFiltersChange, onUpdateIssue,
}: IssuesListProps) {
  const { selectedCompanyId, canWrite = true } = useCompany();
  const { openNewIssue } = useDialog();
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;

  // Scope the storage key per company so folding/view state is independent across companies.
  const scopedKey = selectedCompanyId ? `${viewStateKey}:${selectedCompanyId}` : viewStateKey;

  const [viewState, setViewState] = useState<IssueViewState>(() => {
    if (initialAssignees) {
      return { ...defaultViewState, assignees: initialAssignees, statuses: [] };
    }
    return getViewState(scopedKey);
  });
  const [issueSearch, setIssueSearch] = useState(initialSearch ?? "");
  const [debouncedIssueSearch, setDebouncedIssueSearch] = useState(issueSearch);
  const normalizedIssueSearch = debouncedIssueSearch.trim();

  useEffect(() => {
    setIssueSearch(initialSearch ?? "");
  }, [initialSearch]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      setDebouncedIssueSearch(issueSearch);
    }, 300);
    return () => window.clearTimeout(timeoutId);
  }, [issueSearch]);

  // Reload view state from localStorage when company changes (scopedKey changes).
  const prevScopedKey = useRef(scopedKey);
  useEffect(() => {
    if (prevScopedKey.current !== scopedKey) {
      prevScopedKey.current = scopedKey;
      setViewState(initialAssignees
        ? { ...defaultViewState, assignees: initialAssignees, statuses: [] }
        : getViewState(scopedKey));
    }
  }, [scopedKey, initialAssignees]);

  const updateView = useCallback((patch: Partial<IssueViewState>) => {
    setViewState((prev) => {
      const next = { ...prev, ...patch };
      saveViewState(scopedKey, next);
      return next;
    });
  }, [scopedKey]);

  const { data: searchedIssues = [], isFetching: isSearchFetching } = useQuery({
    queryKey: queryKeys.issues.search(selectedCompanyId!, normalizedIssueSearch, projectId),
    queryFn: () => issuesApi.list(selectedCompanyId!, { q: normalizedIssueSearch, projectId }),
    enabled: !!selectedCompanyId && normalizedIssueSearch.length > 0,
  });

  const handleSearchChange = useCallback((next: string) => {
    setIssueSearch(next);
    if (next === "") setDebouncedIssueSearch("");
    onSearchChange?.(next);
  }, [onSearchChange]);

  const isSearching = issueSearch.trim().length > 0 && (issueSearch.trim() !== normalizedIssueSearch || Boolean(isSearchFetching));
  const sourceIssues = normalizedIssueSearch.length > 0 ? searchedIssues : issues;

  const agentNameById = useMemo(
    () => new Map((agents ?? []).map((agent): [string, string] => [agent.id, agent.name])),
    [agents],
  );

  const filtered = useMemo(() => {
    const filteredByControls = applyFilters(sourceIssues, viewState, currentUserId);
    return sortIssues(filteredByControls, viewState);
  }, [sourceIssues, viewState, currentUserId]);

  const { data: labels } = useQuery({
    queryKey: queryKeys.issues.labels(selectedCompanyId!),
    queryFn: () => issuesApi.listLabels(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const activeFilterCount = countActiveFilters(viewState);
  useEffect(() => {
    onFiltersChange?.(activeFilterCount);
  }, [activeFilterCount, onFiltersChange]);

  const groupedContent = useMemo(
    () => groupIssues(filtered, viewState.groupBy, agentNameById, currentUserId),
    [filtered, viewState.groupBy, agentNameById, currentUserId],
  );

  const newIssueDefaults = (groupKey?: string) => {
    const defaults: Record<string, string> = {};
    if (projectId) defaults.projectId = projectId;
    if (groupKey) {
      if (viewState.groupBy === "status") defaults.status = groupKey;
      else if (viewState.groupBy === "priority") defaults.priority = groupKey;
      else if (viewState.groupBy === "assignee" && groupKey !== "__unassigned") {
        if (groupKey.startsWith("__user:")) defaults.assigneeUserId = groupKey.slice("__user:".length);
        else defaults.assigneeAgentId = groupKey;
      }
    }
    return defaults;
  };

  const density = viewState.density ?? "comfortable";
  const filteredIds = useMemo(() => filtered.map((issue) => issue.id), [filtered]);
  const visibleIssueIds = useMemo(
    () => groupedContent.flatMap((g) => (viewState.collapsedGroups.includes(g.key) ? [] : g.items.map((i) => i.id))),
    [groupedContent, viewState.collapsedGroups],
  );
  const { activeSelectedIds, clearSelection, toggleSelect, toggleGroupSelect } = useIssueBulkSelection(filteredIds, visibleIssueIds);
  const groupKeys = useMemo(() => groupedContent.map((g) => g.key), [groupedContent]);
  const allGroupsCollapsed = groupKeys.length > 0 && groupKeys.every((k) => viewState.collapsedGroups.includes(k));
  const handleToggleCollapseAll = useCallback(
    () => updateView({ collapsedGroups: toggleAllCollapsedGroups(viewState.collapsedGroups, groupKeys) }),
    [groupKeys, updateView, viewState.collapsedGroups],
  );

  const virtualScrollRef = useRef<HTMLDivElement>(null);
  const activeRowIdxRef = useRef(-1);
  const [activeVirtualId, setActiveVirtualId] = useState<string | null>(null);
  const isFlatVirtual = !isLoading && viewState.viewMode === "list" && viewState.groupBy === "none" && filtered.length > FLAT_VIRTUAL_THRESHOLD;
  const virtual = useVirtualWindow({
    count: isFlatVirtual ? filtered.length : 0,
    estimateSize: density === "compact" ? 36 : 46,
    overscan: 8,
    enabled: isFlatVirtual,
    scrollContainerRef: virtualScrollRef,
  });

  useEffect(() => {
    activeRowIdxRef.current = -1;
    setActiveVirtualId(null);
  }, [filtered, isFlatVirtual]);

  useEffect(() => {
    if (!isFlatVirtual || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const t = e.target;
      if (t instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      if (t instanceof Element && t.closest('[contenteditable="true"], [contenteditable=""]')) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [aria-modal="true"], [data-slot="popover-content"][data-state="open"]')) return;
      if (e.key === "Escape") { activeRowIdxRef.current = -1; setActiveVirtualId(null); return; }
      if (e.key !== "j" && e.key !== "k") return;
      const selEl = virtualScrollRef.current?.querySelector<HTMLAnchorElement>('a[href*="/issues/"][data-pw-selected="true"]');
      let cur = activeRowIdxRef.current;
      if (selEl) {
        const href = selEl.getAttribute("href") ?? "";
        const found = filtered.findIndex((item) => href.endsWith(`/issues/${item.identifier ?? item.id}`));
        if (found !== -1) cur = found;
      }
      const next = cur === -1 ? (e.key === "j" ? 0 : filtered.length - 1) : Math.min(filtered.length - 1, Math.max(0, cur + (e.key === "j" ? 1 : -1)));
      activeRowIdxRef.current = next;
      setActiveVirtualId(filtered[next]?.id ?? null);
      virtual.scrollToIndex(next, "nearest");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filtered, isFlatVirtual, virtual.scrollToIndex]);

  useEffect(() => {
    if (!isFlatVirtual) return;
    const root = virtualScrollRef.current;
    if (!root) return;
    const activeIssue = activeVirtualId ? filtered.find((item) => item.id === activeVirtualId) : null;
    const targetSuffix = activeIssue ? `/issues/${activeIssue.identifier ?? activeIssue.id}` : null;
    for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href*="/issues/"]')) {
      if (targetSuffix && (link.getAttribute("href") ?? "").endsWith(targetSuffix)) link.setAttribute("data-pw-selected", "true");
      else link.removeAttribute("data-pw-selected");
    }
  }, [isFlatVirtual, activeVirtualId, filtered, virtual.startIndex, virtual.endIndex]);

  return (
    <div className="space-y-4 tabular-nums" data-density={density}>
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-border bg-card px-2 py-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:border-border dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] sm:h-10 sm:flex-nowrap sm:gap-3 sm:py-0">
        <Button type="button" aria-label="New Work Item" size="sm" variant="outline" className="h-8 shrink-0 rounded-md border-blue-600/20 bg-blue-600 font-semibold text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] hover:bg-blue-500 dark:border-cyan-400/50 dark:bg-cyan-600 dark:text-cyan-50 dark:hover:bg-cyan-500" onClick={() => openNewIssue(newIssueDefaults())}>
          <Plus className="h-4 w-4 sm:mr-1" />
          <span className="hidden sm:inline">New Work Item</span>
        </Button>
        <div className="order-last w-full min-w-0 sm:order-none sm:mr-auto sm:w-auto [&>div]:w-full [&>div>div]:w-full sm:[&>div]:w-auto sm:[&>div>div]:w-64 md:[&>div>div]:w-80">
          <IssuesSearchInput
            value={issueSearch} onChange={handleSearchChange}
            visibleCount={filtered.length} totalCount={sourceIssues.length}
            isSearching={isSearching} hasFilters={hasActiveIssuesFilters(viewState)}
          />
        </div>
        <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
          {/* View mode toggle */}
          <div className="mr-1 flex items-center overflow-hidden rounded-[10px] border border-border bg-muted/40 dark:border-border dark:bg-muted/40">
            <button
              className={`p-1.5 transition-colors ${viewState.viewMode === "list" ? "bg-card text-foreground shadow-[inset_0_0_0_1px_rgba(15,23,42,0.08),inset_0_-2px_0_var(--color-blue-600)] dark:bg-muted/40 dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),inset_0_-2px_0_var(--color-cyan-400)]" : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground"}`}
              onClick={() => updateView({ viewMode: "list" })}
              title="List view" aria-label="List view" type="button" aria-pressed={viewState.viewMode === "list"}
            >
              <List className="h-3.5 w-3.5" />
            </button>
            <button
              className={`p-1.5 transition-colors ${viewState.viewMode === "board" ? "bg-card text-foreground shadow-[inset_0_0_0_1px_rgba(15,23,42,0.08),inset_0_-2px_0_var(--color-blue-600)] dark:bg-muted/40 dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),inset_0_-2px_0_var(--color-cyan-400)]" : "text-muted-foreground hover:text-foreground dark:text-muted-foreground dark:hover:text-foreground"}`}
              onClick={() => updateView({ viewMode: "board" })}
              title="Board view" aria-label="Board view" type="button" aria-pressed={viewState.viewMode === "board"}
            >
              <Columns3 className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Filter */}
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" aria-label={activeFilterCount > 0 ? `Filters: ${activeFilterCount}` : "Filter"} variant="ghost" size="sm" className={`h-8 rounded-md px-2 text-xs hover:bg-muted/40 hover:text-foreground dark:hover:bg-muted/40 dark:hover:text-foreground ${activeFilterCount > 0 ? "text-blue-700 dark:text-cyan-300" : "text-muted-foreground dark:text-muted-foreground"}`}>
                <Filter className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" />
                <span className="hidden sm:inline">{activeFilterCount > 0 ? `Filters: ${activeFilterCount}` : "Filter"}</span>
                {activeFilterCount > 0 && (
                  <span className="sm:hidden text-[10px] font-medium ml-0.5">{activeFilterCount}</span>
                )}
                {activeFilterCount > 0 && (
                  <X
                    className="h-3 w-3 ml-1 hidden sm:block"
                    onClick={(e) => {
                      e.stopPropagation();
                      updateView(EMPTY_ISSUES_FILTER_RESET);
                    }}
                  />
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="tactile-card w-[min(480px,calc(100vw-2rem))] rounded-[12px] border-border bg-card p-0 dark:border-border dark:bg-none dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_10px_28px_-18px_rgba(0,0,0,0.85)]">
              <div className="p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">Filters</span>
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => updateView(EMPTY_ISSUES_FILTER_RESET)}
                    >
                      Clear
                    </button>
                  )}
                </div>

                {/* Quick filters */}
                <div className="space-y-1.5">
                  <span className="text-xs text-muted-foreground">Quick filters</span>
                  <div className="flex flex-wrap gap-1.5">
                    {quickFilterPresets.map((preset) => {
                      const isActive = arraysEqual(viewState.statuses, preset.statuses);
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          className={`px-2.5 py-1 text-xs rounded-full border transition-colors ${
                            isActive
                              ? "border-blue-600/30 bg-blue-600 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] dark:border-cyan-400/45 dark:bg-cyan-600 dark:text-cyan-50"
                              : "border-border text-muted-foreground hover:border-blue-500/40 hover:text-foreground dark:border-border dark:text-muted-foreground dark:hover:border-cyan-400/40 dark:hover:text-foreground"
                          }`}
                          onClick={() => updateView({ statuses: isActive ? [] : [...preset.statuses] })}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="border-t border-border" />

                {/* Multi-column filter sections */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
                  {/* Status */}
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">Status</span>
                    <div className="space-y-0.5">
                      {statusOrder.map((s) => (
                        <label key={s} className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                          <Checkbox aria-label={`Status: ${statusLabel(s)}`} checked={viewState.statuses.includes(s)} onCheckedChange={() => updateView({ statuses: toggleInArray(viewState.statuses, s) })} />
                          <StatusIcon status={s} />
                          <span className="text-sm">{paperworkIssueStatusLabel(s)}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Priority + Assignee stacked in right column */}
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">Priority</span>
                      <div className="space-y-0.5">
                        {priorityOrder.map((p) => (
                          <label key={p} className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                            <Checkbox aria-label={`Priority: ${statusLabel(p)}`} checked={viewState.priorities.includes(p)} onCheckedChange={() => updateView({ priorities: toggleInArray(viewState.priorities, p) })} />
                            <PriorityIcon priority={p} />
                            <span className="text-sm">{statusLabel(p)}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">Assignee</span>
                      <div className="space-y-0.5 max-h-32 overflow-y-auto">
                        <label className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                          <Checkbox aria-label="Assignee: No assignee" checked={viewState.assignees.includes("__unassigned")} onCheckedChange={() => updateView({ assignees: toggleInArray(viewState.assignees, "__unassigned") })} />
                          <span className="text-sm">No assignee</span>
                        </label>
                        {currentUserId && (
                          <label className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                            <Checkbox aria-label="Assignee: Me" checked={viewState.assignees.includes("__me")} onCheckedChange={() => updateView({ assignees: toggleInArray(viewState.assignees, "__me") })} />
                            <User className="h-3.5 w-3.5 text-muted-foreground" />
                            <span className="text-sm">Me</span>
                          </label>
                        )}
                        {(agents ?? []).map((agent) => (
                          <label key={agent.id} className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                            <Checkbox aria-label={`Assignee: ${agent.name}`} checked={viewState.assignees.includes(agent.id)} onCheckedChange={() => updateView({ assignees: toggleInArray(viewState.assignees, agent.id) })} />
                            <span className="text-sm">{agent.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    {labels && labels.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-xs text-muted-foreground">Labels</span>
                        <div className="space-y-0.5 max-h-32 overflow-y-auto">
                          {labels.map((label) => (
                            <label key={label.id} className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                              <Checkbox aria-label={`Label: ${label.name}`} checked={viewState.labels.includes(label.id)} onCheckedChange={() => updateView({ labels: toggleInArray(viewState.labels, label.id) })} />
                              <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: label.color }} />
                              <span className="text-sm">{label.name}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {projects && projects.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-xs text-muted-foreground">Work Context</span>
                        <div className="space-y-0.5 max-h-32 overflow-y-auto">
                          {projects.map((project) => (
                            <label key={project.id} className="flex items-center gap-2 px-2 py-1 rounded-sm hover:bg-muted/40 cursor-pointer">
                              <Checkbox aria-label={`Work Context: ${project.name}`} checked={viewState.projects.includes(project.id)} onCheckedChange={() => updateView({ projects: toggleInArray(viewState.projects, project.id) })} />
                              <span className="text-sm">{project.name}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>

          {/* Sort (list view only) */}
          {viewState.viewMode === "list" && (
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" aria-label="Sort" variant="ghost" size="sm" className="h-8 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground dark:text-muted-foreground dark:hover:bg-muted/40 dark:hover:text-foreground">
                  <ArrowUpDown className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" />
                  <span className="hidden sm:inline">Sort</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-48 tactile-card rounded-[12px] border-border bg-card p-0 dark:border-border dark:bg-none dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_10px_28px_-18px_rgba(0,0,0,0.85)]">
                <div className="p-2 space-y-0.5">
                  {([
                    ["status", "Status"],
                    ["priority", "Priority"],
                    ["title", "Title"],
                    ["created", "Created"],
                    ["updated", "Updated"],
                  ] as const).map(([field, label]) => (
                    <button
                      key={field}
                      type="button"
                      className={`flex items-center justify-between w-full px-2 py-1.5 text-sm rounded-sm ${
                        viewState.sortField === field ? "bg-blue-50 text-foreground shadow-[inset_2px_0_0_var(--color-blue-600)] dark:bg-muted/40 dark:text-foreground dark:shadow-[inset_2px_0_0_var(--color-cyan-400)]" : "text-muted-foreground hover:bg-muted/40 dark:text-muted-foreground dark:hover:bg-muted/40 dark:hover:text-foreground"
                      }`}
                      onClick={() => {
                        if (viewState.sortField === field) {
                          updateView({ sortDir: viewState.sortDir === "asc" ? "desc" : "asc" });
                        } else {
                          updateView({ sortField: field, sortDir: "asc" });
                        }
                      }}
                    >
                      <span>{label}</span>
                      {viewState.sortField === field && (
                        <span className="text-xs text-muted-foreground">
                          {viewState.sortDir === "asc" ? "\u2191" : "\u2193"}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}

          {/* Group (list view only) */}
          {viewState.viewMode === "list" && (
            <Popover>
              <PopoverTrigger asChild>
                <Button type="button" aria-label="Group" variant="ghost" size="sm" className="h-8 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground dark:text-muted-foreground dark:hover:bg-muted/40 dark:hover:text-foreground">
                  <Layers className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" />
                  <span className="hidden sm:inline">Group</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-44 tactile-card rounded-[12px] border-border bg-card p-0 dark:border-border dark:bg-none dark:bg-card dark:text-foreground dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_10px_28px_-18px_rgba(0,0,0,0.85)]">
                <div className="p-2 space-y-0.5">
                  {([
                    ["status", "Status"],
                    ["priority", "Priority"],
                    ["assignee", "Assignee"],
                    ["none", "None"],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`flex items-center justify-between w-full px-2 py-1.5 text-sm rounded-sm ${
                        viewState.groupBy === value ? "bg-blue-50 text-foreground shadow-[inset_2px_0_0_var(--color-blue-600)] dark:bg-muted/40 dark:text-foreground dark:shadow-[inset_2px_0_0_var(--color-cyan-400)]" : "text-muted-foreground hover:bg-muted/40 dark:text-muted-foreground dark:hover:bg-muted/40 dark:hover:text-foreground"
                      }`}
                      onClick={() => updateView({ groupBy: value })}
                    >
                      <span>{label}</span>
                      {viewState.groupBy === value && <Check className="h-3.5 w-3.5" />}
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}

          {viewState.viewMode === "list" && viewState.groupBy !== "none" && groupedContent.length > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={handleToggleCollapseAll}
              aria-label={allGroupsCollapsed ? "Expand all groups" : "Collapse all groups"}
              title={allGroupsCollapsed ? "Expand all groups" : "Collapse all groups"}
              className="h-8 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground">
              {allGroupsCollapsed
                ? <ChevronsUpDown className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" aria-hidden="true" />
                : <ChevronsDownUp className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" aria-hidden="true" />}
              <span className="hidden md:inline">{allGroupsCollapsed ? "Expand all" : "Collapse all"}</span>
            </Button>
          )}
          {viewState.viewMode === "list" && (
            <Button type="button" variant="ghost" size="sm" aria-pressed={density === "compact"}
              aria-label={density === "compact" ? "Switch to comfortable density" : "Switch to compact density"}
              title={density === "compact" ? "Comfortable density" : "Compact density"}
              className={cn("h-8 rounded-md px-2 text-xs hover:bg-muted/40 hover:text-foreground", density === "compact" ? "bg-muted/50 text-foreground" : "text-muted-foreground")}
              onClick={() => updateView({ density: density === "compact" ? "comfortable" : "compact" })}>
              <Rows3 className="h-3.5 w-3.5 sm:h-3 sm:w-3 sm:mr-1" aria-hidden="true" />
              <span className="hidden md:inline">{density === "compact" ? "Compact" : "Comfortable"}</span>
            </Button>
          )}
        </div>
      </div>

      <IssuesActiveFiltersBar
        viewState={viewState} onUpdateView={updateView}
        agentNameById={agentNameById} labels={labels} projects={projects}
      />

      {isLoading && <div role="status" aria-live="polite" aria-label="Loading work items"><PageSkeleton variant="issues-list" /></div>}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}

      {!isLoading && filtered.length === 0 && viewState.viewMode === "list" && (
        <div aria-live="polite"><EmptyState
          icon={CircleDot}
          message="No work items match the current filters or search."
          action="Create Work Item"
          onAction={() => openNewIssue(newIssueDefaults())}
        /></div>
      )}

      {viewState.viewMode === "board" ? (
        <Suspense fallback={<PageSkeleton variant="issues-list" />}>
          <KanbanBoard
            issues={filtered}
            agents={agents}
            liveIssueIds={liveIssueIds}
            projectId={projectId}
            onUpdateIssue={onUpdateIssue}
          />
        </Suspense>
      ) : (
        groupedContent.map((group) => {
          const groupIds = group.items.map((i) => i.id);
          const selectedInGroup = groupIds.filter((id) => activeSelectedIds.has(id)).length;
          const allSelected = groupIds.length > 0 && selectedInGroup === groupIds.length;
          const someSelected = selectedInGroup > 0 && !allSelected;
          return (
          <Collapsible key={group.key}
            className={cn("tabular-nums", group.items.length > 0 && "overflow-clip rounded-[12px] border border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:border-border dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]")}
            open={!viewState.collapsedGroups.includes(group.key)}
            onOpenChange={(open) => {
              updateView({
                collapsedGroups: open
                  ? viewState.collapsedGroups.filter((k) => k !== group.key)
                  : [...viewState.collapsedGroups, group.key],
              });
            }}
          >
            {group.label && (
              <div className="sticky top-0 z-10 flex items-center gap-1.5 border-b border-border bg-card/95 py-1.5 pl-2 pr-3 text-muted-foreground tabular-nums backdrop-blur-sm dark:border-border dark:text-muted-foreground">
                {canWrite && (
                  <button type="button" role="checkbox"
                    aria-checked={allSelected ? "true" : someSelected ? "mixed" : "false"}
                    aria-label={`Select all in ${group.label}`}
                    onClick={(e) => { e.stopPropagation(); toggleGroupSelect(groupIds); }}
                    className={cn("inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      allSelected || someSelected ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background text-transparent hover:border-ring")}>
                    {allSelected ? <Check className="size-3" aria-hidden="true" /> : someSelected ? <Minus className="size-3" aria-hidden="true" /> : null}
                  </button>
                )}
                <CollapsibleTrigger className="flex items-center gap-1.5">
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform [[data-state=open]>&]:rotate-90" aria-hidden="true" />
                  <span className="text-sm font-semibold uppercase tracking-wide">
                    {viewState.groupBy === "status" ? paperworkIssueStatusLabel(group.key) : group.label}
                  </span>
                  <span data-testid="group-item-count" className="inline-flex min-w-5 items-center justify-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                    {group.items.length}
                  </span>
                </CollapsibleTrigger>
                <Button type="button" aria-label={`New Work Item in ${group.label}`} variant="ghost" size="icon-xs"
                  className="ml-auto text-muted-foreground" onClick={() => openNewIssue(newIssueDefaults(group.key))}>
                  <Plus className="h-3 w-3" aria-hidden="true" />
                </Button>
              </div>
            )}
            <CollapsibleContent>
              {(() => {
                const useVirtual = isFlatVirtual && group.key === "__all";
                const renderedItems = useVirtual ? group.items.slice(virtual.startIndex, virtual.endIndex + 1) : group.items;
                const rows = renderedItems.map((issue) => (
                  <IssueRow
                    key={issue.id} issue={issue} issueLinkState={issueLinkState}
                    desktopLeadingSpacer={!canWrite} selected={activeSelectedIds.has(issue.id)}
                    onToggleSelect={canWrite ? toggleSelect : undefined} canWrite={canWrite} density={density}
                    className="border-border text-foreground tabular-nums hover:bg-muted/40"
                    mobileLeading={<StatusIcon status={issue.status} onChange={(s) => onUpdateIssue(issue.id, { status: s })} />}
                    desktopMetaLeading={(
                      <>
                        <span className="hidden sm:inline-flex">
                          <PriorityIcon priority={issue.priority} onChange={onUpdateIssue ? (priority) => onUpdateIssue(issue.id, { priority }) : undefined} />
                        </span>
                        <span className="hidden shrink-0 sm:inline-flex">
                          <StatusIcon status={issue.status} onChange={(s) => onUpdateIssue(issue.id, { status: s })} />
                        </span>
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                          {issue.identifier ?? issue.id.slice(0, 8)}
                        </span>
                        {liveIssueIds?.has(issue.id) && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-cyan-600/25 bg-cyan-500/10 px-1.5 py-0.5 tabular-nums dark:border-cyan-400/35 dark:bg-cyan-400/10 sm:gap-1.5 sm:px-2">
                            <span className="relative flex h-2 w-2">
                              <span className="absolute inline-flex h-full w-full animate-pulse rounded-full bg-cyan-500 opacity-75 dark:bg-cyan-400" />
                              <span className="relative inline-flex h-2 w-2 rounded-full bg-cyan-500 dark:bg-cyan-400" />
                            </span>
                            <span className="hidden text-[11px] font-semibold text-cyan-700 dark:text-cyan-300 sm:inline">Live</span>
                          </span>
                        )}
                      </>
                    )}
                    mobileMeta={timeAgo(issue.updatedAt)}
                    desktopTrailing={(
                      <>
                        {(issue.labels ?? []).length > 0 && (
                          <span className="hidden items-center gap-1 overflow-hidden md:flex md:max-w-[240px]">
                            {(issue.labels ?? []).slice(0, 3).map((label) => (
                              <span key={label.id} className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium"
                                style={{ borderColor: label.color, color: label.color, backgroundColor: `${label.color}1f` }}>
                                {label.name}
                              </span>
                            ))}
                            {(issue.labels ?? []).length > 3 && (
                              <span className="text-[10px] text-muted-foreground">+{(issue.labels ?? []).length - 3}</span>
                            )}
                          </span>
                        )}
                        <IssueAssigneePicker
                          assigneeAgentId={issue.assigneeAgentId} assigneeUserId={issue.assigneeUserId}
                          agents={agents} agentNameById={agentNameById} currentUserId={currentUserId}
                          disabled={!canWrite} onSelect={(assigneeAgentId, assigneeUserId) => onUpdateIssue(issue.id, { assigneeAgentId, assigneeUserId })}
                        />
                      </>
                    )}
                    trailingMeta={formatDate(issue.createdAt)}
                  />
                ));
                if (!useVirtual) return rows;
                return (
                  <div ref={virtualScrollRef} data-virtualized="true" className="max-h-[70vh] overflow-y-auto">
                    {virtual.topSpacerPx > 0 && <div aria-hidden="true" data-virtual-spacer="top" style={{ height: virtual.topSpacerPx }} />}
                    {rows}
                    {virtual.bottomSpacerPx > 0 && <div aria-hidden="true" data-virtual-spacer="bottom" style={{ height: virtual.bottomSpacerPx }} />}
                  </div>
                );
              })()}
            </CollapsibleContent>
          </Collapsible>
          );
        })
      )}

      <IssuesBulkActionBar
        selectedIds={activeSelectedIds}
        companyId={selectedCompanyId}
        agents={agents}
        currentUserId={currentUserId}
        canWrite={canWrite}
        onClear={clearSelection}
      />
    </div>
  );
}
