import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { CircleDot, Flag, Loader2, User } from "lucide-react";
import { issuesApi } from "../api/issues";
import { useOptionalToast } from "../context/ToastContext";
import { formatAssigneeUserLabel } from "../lib/assignees";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Identity } from "./Identity";
import { PriorityIcon } from "./PriorityIcon";
import { PAPERWORK_SELECTABLE_WORK_STATUSES, StatusIcon } from "./StatusIcon";
import {
  BULK_UPDATE_CONCURRENCY,
  paperworkIssueStatusLabel,
  priorityOrder,
  runBatchedIssueUpdates,
  selectRangeIds,
  statusLabel,
  toggleGroupIds,
} from "./issuesListView";

export { BULK_UPDATE_CONCURRENCY };

export interface IssueAssigneeOption {
  id: string;
  name: string;
}

export function useIssueBulkSelection(filteredIds: readonly string[], visibleOrderedIds: readonly string[]) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const lastSelectedIdRef = useRef<string | null>(null);
  const filteredIdSet = useMemo(() => new Set(filteredIds), [filteredIds]);
  const activeSelectedIds = useMemo(() => {
    if (selectedIds.size === 0) return selectedIds;
    const next = new Set<string>();
    for (const id of selectedIds) if (filteredIdSet.has(id)) next.add(id);
    return next;
  }, [selectedIds, filteredIdSet]);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
  }, []);

  const toggleSelect = useCallback((issueId: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      if (shiftKey && lastSelectedIdRef.current) {
        return selectRangeIds(visibleOrderedIds, lastSelectedIdRef.current, issueId, prev);
      }
      const next = new Set(prev);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
    lastSelectedIdRef.current = issueId;
  }, [visibleOrderedIds]);

  const toggleGroupSelect = useCallback((groupItemIds: readonly string[]) => {
    setSelectedIds((prev) => toggleGroupIds(prev, groupItemIds));
    lastSelectedIdRef.current = groupItemIds[groupItemIds.length - 1] ?? null;
  }, []);

  useEffect(() => {
    if (activeSelectedIds.size === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"], [data-slot="popover-content"][data-state="open"]')) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      event.preventDefault();
      clearSelection();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeSelectedIds.size, clearSelection]);

  return { activeSelectedIds, clearSelection, toggleSelect, toggleGroupSelect };
}

export interface IssueAssigneePickerProps {
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  agents?: IssueAssigneeOption[];
  agentNameById?: Map<string, string>;
  currentUserId?: string | null;
  disabled?: boolean;
  variant?: "row" | "bulk";
  onSelect: (assigneeAgentId: string | null, assigneeUserId: string | null) => void;
}

export function IssueAssigneePicker({
  assigneeAgentId = null, assigneeUserId = null, agents, agentNameById,
  currentUserId = null, disabled = false, variant = "row", onSelect,
}: IssueAssigneePickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const handleOpenChange = (next: boolean) => { setOpen(next); if (!next) setSearch(""); };
  const selectAssignee = (agentId: string | null, userId: string | null) => { onSelect(agentId, userId); handleOpenChange(false); };
  const resolvedAgentName = assigneeAgentId
    ? (agentNameById?.get(assigneeAgentId) ?? agents?.find((a) => a.id === assigneeAgentId)?.name)
    : undefined;
  const assigneeLabel = resolvedAgentName
    ?? (assigneeUserId ? (formatAssigneeUserLabel(assigneeUserId, currentUserId) ?? "User") : "Assignee");
  const filteredAgents = (agents ?? []).filter((a) => (search.trim() ? a.name.toLowerCase().includes(search.toLowerCase()) : true));
  const itemClass = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const toggleTrigger = (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); handleOpenChange(!open); };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        {variant === "bulk" ? (
          <Button type="button" variant="outline" size="sm" disabled={disabled} aria-label="Bulk assign" className="h-7 gap-1.5 text-xs" onClick={toggleTrigger}>
            <User className="size-3.5" aria-hidden="true" />
            <span>Assignee</span>
          </Button>
        ) : (
          <button
            type="button" data-pw-assignee-trigger="true" disabled={disabled} title={assigneeLabel} onClick={toggleTrigger}
            className="flex w-[160px] max-w-[160px] min-w-0 shrink-0 items-center overflow-hidden rounded-md px-2 py-1 text-left text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-60 sm:w-[180px] sm:max-w-[180px]"
          >
            {resolvedAgentName ? (
              <Identity
                name={resolvedAgentName}
                size="sm"
                className="w-full min-w-0 flex-1 overflow-hidden [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1 [&>span:last-child]:truncate"
              />
            ) : (
              <span className={cn("inline-flex w-full min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs", !assigneeUserId && "text-muted-foreground")}>
                <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/35 bg-muted/30">
                  <User className="size-3" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1 truncate">{assigneeLabel}</span>
              </span>
            )}
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent className="tactile-card w-56 rounded-xl border-border bg-card p-1 text-card-foreground shadow-lg" align="end" onClick={(e) => e.stopPropagation()} onPointerDownOutside={() => setSearch("")}>
        <input
          className="mb-1 w-full border-b border-border bg-transparent px-2 py-1.5 text-xs text-foreground outline-none placeholder:text-muted-foreground"
          placeholder="Search assignees..." aria-label="Search assignees" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus
        />
        <div className="max-h-48 overflow-y-auto overscroll-contain">
          <button type="button" className={cn(itemClass, variant === "row" && !assigneeAgentId && !assigneeUserId && "bg-accent text-accent-foreground")}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); selectAssignee(null, null); }}>
            No assignee
          </button>
          {currentUserId && (
            <button type="button" className={cn(itemClass, variant === "row" && assigneeUserId === currentUserId && "bg-accent text-accent-foreground")}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); selectAssignee(null, currentUserId); }}>
              <User className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>Me</span>
            </button>
          )}
          {filteredAgents.map((agent) => (
            <button key={agent.id} type="button" className={cn(itemClass, variant === "row" && assigneeAgentId === agent.id && "bg-accent text-accent-foreground")}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); selectAssignee(agent.id, null); }}>
              <Identity name={agent.name} size="sm" className="min-w-0 flex-1 overflow-hidden" />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface IssuesBulkActionBarProps {
  selectedIds: ReadonlySet<string>;
  companyId?: string | null;
  agents?: IssueAssigneeOption[];
  currentUserId?: string | null;
  canWrite?: boolean;
  onClear: () => void;
}

export function IssuesBulkActionBar({
  selectedIds, companyId, agents, currentUserId = null, canWrite, onClear,
}: IssuesBulkActionBarProps) {
  const queryClient = useContext(QueryClientContext);
  const toast = useOptionalToast();
  const [statusOpen, setStatusOpen] = useState(false);
  const [priorityOpen, setPriorityOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [errorSummary, setErrorSummary] = useState<string | null>(null);

  const runBulkUpdate = useCallback(async (patch: Record<string, unknown>) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || isPending) return;
    setIsPending(true);
    setErrorSummary(null);
    setStatusOpen(false);
    setPriorityOpen(false);
    try {
      const { succeeded, failed } = await runBatchedIssueUpdates(ids, (id) => issuesApi.update(id, patch));
      await queryClient?.invalidateQueries({ queryKey: companyId ? ["issues", companyId] : ["issues"] });
      if (failed === 0) {
        toast?.pushToast({ title: `Updated ${succeeded} work ${succeeded === 1 ? "item" : "items"}`, tone: "success" });
        onClear();
      } else {
        const message = succeeded > 0
          ? `Updated ${succeeded}, ${failed} failed`
          : `Failed to update ${failed} work ${failed === 1 ? "item" : "items"}`;
        setErrorSummary(message);
        toast?.pushToast({ title: message, tone: succeeded > 0 ? "warn" : "error" });
      }
    } finally {
      setIsPending(false);
    }
  }, [selectedIds, isPending, queryClient, companyId, toast, onClear]);

  if (selectedIds.size === 0 || canWrite === false) return null;

  return (
    <div
      role="region" aria-label="Bulk actions" aria-busy={isPending || undefined}
      className="sticky bottom-3 z-30 mx-auto flex w-fit max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-card/95 px-3 py-2 text-card-foreground shadow-lg backdrop-blur-sm pb-[max(0.5rem,env(safe-area-inset-bottom))]"
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-semibold tabular-nums text-foreground" aria-live="polite">
        {isPending && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />}
        <span>{selectedIds.size} selected</span>
      </span>
      <span className="h-4 w-px bg-border" aria-hidden="true" />
      <Popover open={statusOpen} onOpenChange={setStatusOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm" disabled={isPending} aria-label="Bulk change status" className="h-7 gap-1.5 text-xs">
            <CircleDot className="size-3.5" aria-hidden="true" />
            <span>Status</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-40 rounded-xl border-border bg-card p-1 text-card-foreground shadow-lg" align="center">
          {PAPERWORK_SELECTABLE_WORK_STATUSES.map((status) => (
            <Button key={status} type="button" variant="ghost" size="sm" className="w-full justify-start gap-2 text-xs" onClick={() => void runBulkUpdate({ status })}>
              <StatusIcon status={status} />
              <span>{paperworkIssueStatusLabel(status)}</span>
            </Button>
          ))}
        </PopoverContent>
      </Popover>
      <Popover open={priorityOpen} onOpenChange={setPriorityOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm" disabled={isPending} aria-label="Bulk change priority" className="h-7 gap-1.5 text-xs">
            <Flag className="size-3.5" aria-hidden="true" />
            <span>Priority</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-36 rounded-xl border-border bg-card p-1 text-card-foreground shadow-lg" align="center">
          {priorityOrder.map((priority) => (
            <Button key={priority} type="button" variant="ghost" size="sm" className="w-full justify-start gap-2 text-xs" onClick={() => void runBulkUpdate({ priority })}>
              <PriorityIcon priority={priority} />
              <span>{statusLabel(priority)}</span>
            </Button>
          ))}
        </PopoverContent>
      </Popover>
      <IssueAssigneePicker
        variant="bulk" agents={agents} currentUserId={currentUserId} disabled={isPending}
        onSelect={(assigneeAgentId, assigneeUserId) => void runBulkUpdate({ assigneeAgentId, assigneeUserId })}
      />
      <Button
        type="button" variant="ghost" size="sm" disabled={isPending} aria-label="Clear selection"
        onClick={() => { setErrorSummary(null); onClear(); }}
        className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <span>Clear</span>
        <kbd aria-hidden="true" className="rounded border border-border bg-muted px-1 font-mono text-[10px]">Esc</kbd>
      </Button>
      {errorSummary && <span role="alert" className="text-xs font-medium text-destructive">{errorSummary}</span>}
    </div>
  );
}
