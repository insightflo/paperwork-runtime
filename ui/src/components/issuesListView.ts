import type { Issue, IssueStatus } from "@paperwork/shared";
import { readPaperworkStorageItem, writePaperworkStorageItem } from "../lib/storage-keys";
import { groupBy } from "../lib/groupBy";
import { formatAssigneeUserLabel } from "../lib/assignees";

/* ── IssuesList view state ──
 * Pure helpers for the list's client-side filters, sort and persisted view state.
 * Lifted verbatim from IssuesList.tsx so the legacy component file does not grow. */

export const statusOrder = ["in_progress", "todo", "backlog", "in_review", "blocked", "done", "cancelled"];
export const priorityOrder = ["critical", "high", "medium", "low"];

export function statusLabel(status: string): string {
  return status.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export const PAPERWORK_ISSUE_STATUS_LABELS: Record<IssueStatus, string> = {
  backlog: "대기열",
  todo: "대기",
  in_progress: "진행 중",
  in_review: "검증 중",
  blocked: "차단됨",
  done: "완료",
  cancelled: "취소됨",
};

export function paperworkIssueStatusLabel(status: string): string {
  return PAPERWORK_ISSUE_STATUS_LABELS[status as IssueStatus] ?? statusLabel(status);
}

export type IssueListDensity = "comfortable" | "compact";

export type IssueViewState = {
  statuses: string[];
  priorities: string[];
  assignees: string[];
  labels: string[];
  projects: string[];
  sortField: "status" | "priority" | "title" | "created" | "updated";
  sortDir: "asc" | "desc";
  groupBy: "status" | "priority" | "assignee" | "none";
  viewMode: "list" | "board";
  collapsedGroups: string[];
  density?: IssueListDensity;
};

export const defaultViewState: IssueViewState = {
  statuses: [],
  priorities: [],
  assignees: [],
  labels: [],
  projects: [],
  sortField: "updated",
  sortDir: "desc",
  groupBy: "none",
  viewMode: "list",
  collapsedGroups: [],
  density: "comfortable",
};

export const quickFilterPresets = [
  { label: "All", statuses: [] as string[] },
  { label: "Active", statuses: ["todo", "in_progress", "in_review", "blocked"] },
  { label: PAPERWORK_ISSUE_STATUS_LABELS.backlog, statuses: ["backlog"] },
  { label: PAPERWORK_ISSUE_STATUS_LABELS.done, statuses: ["done", "cancelled"] },
];

export function getViewState(key: string): IssueViewState {
  try {
    const raw = readPaperworkStorageItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<IssueViewState>;
      const density: IssueListDensity = parsed.density === "compact" ? "compact" : "comfortable";
      return { ...defaultViewState, ...parsed, density };
    }
  } catch { /* ignore */ }
  return { ...defaultViewState };
}

export function selectRangeIds(
  orderedIds: readonly string[],
  anchorId: string | null,
  targetId: string,
  selectedIds: ReadonlySet<string>,
): Set<string> {
  const next = new Set(selectedIds);
  if (anchorId) {
    const startIdx = orderedIds.indexOf(anchorId);
    const endIdx = orderedIds.indexOf(targetId);
    if (startIdx !== -1 && endIdx !== -1) {
      const lo = Math.min(startIdx, endIdx);
      const hi = Math.max(startIdx, endIdx);
      for (let i = lo; i <= hi; i += 1) next.add(orderedIds[i]!);
      return next;
    }
  }
  if (next.has(targetId)) next.delete(targetId);
  else next.add(targetId);
  return next;
}

export function toggleGroupIds(selectedIds: ReadonlySet<string>, groupItemIds: readonly string[]): Set<string> {
  const next = new Set(selectedIds);
  const allSelected = groupItemIds.length > 0 && groupItemIds.every((id) => selectedIds.has(id));
  for (const id of groupItemIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function toggleAllCollapsedGroups(currentCollapsed: readonly string[], groupKeys: readonly string[]): string[] {
  const allCollapsed = groupKeys.length > 0 && groupKeys.every((k) => currentCollapsed.includes(k));
  if (allCollapsed) {
    const keySet = new Set(groupKeys);
    return currentCollapsed.filter((k) => !keySet.has(k));
  }
  return Array.from(new Set([...currentCollapsed, ...groupKeys]));
}

export interface IssueGroup {
  key: string;
  label: string | null;
  items: Issue[];
}

export function groupIssues(
  filtered: Issue[],
  groupMode: IssueViewState["groupBy"],
  agentNameById: Map<string, string>,
  currentUserId: string | null,
): IssueGroup[] {
  if (groupMode === "none") return [{ key: "__all", label: null, items: filtered }];
  if (groupMode === "status") {
    const groups = groupBy(filtered, (i) => i.status);
    return statusOrder.filter((s) => groups[s]?.length).map((s) => ({ key: s, label: statusLabel(s), items: groups[s]! }));
  }
  if (groupMode === "priority") {
    const groups = groupBy(filtered, (i) => i.priority);
    return priorityOrder.filter((p) => groups[p]?.length).map((p) => ({ key: p, label: statusLabel(p), items: groups[p]! }));
  }
  const groups = groupBy(
    filtered,
    (issue) => issue.assigneeAgentId ?? (issue.assigneeUserId ? `__user:${issue.assigneeUserId}` : "__unassigned"),
  );
  return Object.keys(groups).map((key) => ({
    key,
    label:
      key === "__unassigned"
        ? "Unassigned"
        : key.startsWith("__user:")
          ? (formatAssigneeUserLabel(key.slice("__user:".length), currentUserId) ?? "User")
          : (agentNameById.get(key) ?? key.slice(0, 8)),
    items: groups[key]!,
  }));
}

export const BULK_UPDATE_CONCURRENCY = 5;

export async function runBatchedIssueUpdates(
  ids: readonly string[],
  updateFn: (id: string) => Promise<unknown>,
  concurrency = BULK_UPDATE_CONCURRENCY,
): Promise<{ succeeded: number; failed: number }> {
  let succeeded = 0;
  let failed = 0;
  for (let i = 0; i < ids.length; i += concurrency) {
    const results = await Promise.allSettled(ids.slice(i, i + concurrency).map((id) => updateFn(id)));
    for (const res of results) {
      if (res.status === "fulfilled") succeeded += 1;
      else failed += 1;
    }
  }
  return { succeeded, failed };
}

export function saveViewState(key: string, state: IssueViewState) {
  writePaperworkStorageItem(key, JSON.stringify(state));
}

export function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

export function toggleInArray(arr: string[], value: string): string[] {
  return arr.includes(value) ? arr.filter((v) => v !== value) : [...arr, value];
}

export function applyFilters(issues: Issue[], state: IssueViewState, currentUserId?: string | null): Issue[] {
  let result = issues;
  if (state.statuses.length > 0) result = result.filter((i) => state.statuses.includes(i.status));
  if (state.priorities.length > 0) result = result.filter((i) => state.priorities.includes(i.priority));
  if (state.assignees.length > 0) {
    result = result.filter((issue) => {
      for (const assignee of state.assignees) {
        if (assignee === "__unassigned" && !issue.assigneeAgentId && !issue.assigneeUserId) return true;
        if (assignee === "__me" && currentUserId && issue.assigneeUserId === currentUserId) return true;
        if (issue.assigneeAgentId === assignee) return true;
      }
      return false;
    });
  }
  if (state.labels.length > 0) result = result.filter((i) => (i.labelIds ?? []).some((id) => state.labels.includes(id)));
  if (state.projects.length > 0) result = result.filter((i) => i.projectId != null && state.projects.includes(i.projectId));
  return result;
}

export function sortIssues(issues: Issue[], state: IssueViewState): Issue[] {
  const sorted = [...issues];
  const dir = state.sortDir === "asc" ? 1 : -1;
  sorted.sort((a, b) => {
    switch (state.sortField) {
      case "status":
        return dir * (statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status));
      case "priority":
        return dir * (priorityOrder.indexOf(a.priority) - priorityOrder.indexOf(b.priority));
      case "title":
        return dir * a.title.localeCompare(b.title);
      case "created":
        return dir * (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      case "updated":
        return dir * (new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime());
      default:
        return 0;
    }
  });
  return sorted;
}

export function countActiveFilters(state: IssueViewState): number {
  let count = 0;
  if (state.statuses.length > 0) count++;
  if (state.priorities.length > 0) count++;
  if (state.assignees.length > 0) count++;
  if (state.labels.length > 0) count++;
  if (state.projects.length > 0) count++;
  return count;
}
