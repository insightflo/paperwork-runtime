import { arraysEqual, defaultViewState, type IssueViewState } from "../components/issuesListView";
import { readPaperworkStorageItem, writePaperworkStorageItem } from "@/lib/storage-keys";
import type { IssuesDensity, IssuesSyncableViewState } from "./issues-url-sync";

export type SavedViewFilters = Pick<
  IssueViewState,
  "statuses" | "priorities" | "assignees" | "labels" | "projects"
>;

export interface BuiltInIssuePreset {
  id: string;
  label: string;
  filters: SavedViewFilters;
  requiresCurrentUser?: boolean;
}

export interface SavedIssueViewState extends SavedViewFilters {
  sortField: IssueViewState["sortField"];
  sortDir: IssueViewState["sortDir"];
  groupBy: IssueViewState["groupBy"];
  viewMode: IssueViewState["viewMode"];
  density?: IssuesDensity;
}

export interface SavedIssueView {
  id: string;
  name: string;
  state: SavedIssueViewState;
  createdAt: string;
  updatedAt: string;
}

const FILTER_FIELDS = ["statuses", "priorities", "assignees", "labels", "projects"] as const;
const MAX_SAVED_VIEWS = 50;
const MAX_VIEW_NAME_LENGTH = 60;
const VALID_SORT_FIELDS = new Set<IssueViewState["sortField"]>(["status", "priority", "title", "created", "updated"]);
const VALID_SORT_DIRS = new Set<IssueViewState["sortDir"]>(["asc", "desc"]);
const VALID_GROUP_BY = new Set<IssueViewState["groupBy"]>(["status", "priority", "assignee", "none"]);
const VALID_VIEW_MODES = new Set<IssueViewState["viewMode"]>(["list", "board"]);

export const EMPTY_SAVED_VIEW_FILTERS: SavedViewFilters = {
  statuses: [], priorities: [], assignees: [], labels: [], projects: [],
};

export const BUILT_IN_ISSUE_PRESETS: readonly BuiltInIssuePreset[] = [
  {
    id: "preset:my-active",
    label: "My Active",
    requiresCurrentUser: true,
    filters: { ...EMPTY_SAVED_VIEW_FILTERS, statuses: ["todo", "in_progress", "blocked"], assignees: ["__me"] },
  },
  {
    id: "preset:urgent-high",
    label: "Urgent & High",
    filters: { ...EMPTY_SAVED_VIEW_FILTERS, priorities: ["critical", "high"] },
  },
  {
    id: "preset:blocked",
    label: "Blocked",
    filters: { ...EMPTY_SAVED_VIEW_FILTERS, statuses: ["blocked"] },
  },
  {
    id: "preset:unassigned",
    label: "Unassigned",
    filters: { ...EMPTY_SAVED_VIEW_FILTERS, assignees: ["__unassigned"] },
  },
];

export function savedViewsStorageKey(companyId?: string | null): string {
  const scope = companyId?.trim();
  return scope ? `paperwork:issues-saved-views:${scope}` : "paperwork:issues-saved-views:default";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function sanitizeSavedState(raw: unknown): SavedIssueViewState | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const sortField = VALID_SORT_FIELDS.has(rec.sortField as IssueViewState["sortField"])
    ? (rec.sortField as IssueViewState["sortField"])
    : defaultViewState.sortField;
  const sortDir = VALID_SORT_DIRS.has(rec.sortDir as IssueViewState["sortDir"])
    ? (rec.sortDir as IssueViewState["sortDir"])
    : defaultViewState.sortDir;
  const groupBy = VALID_GROUP_BY.has(rec.groupBy as IssueViewState["groupBy"])
    ? (rec.groupBy as IssueViewState["groupBy"])
    : defaultViewState.groupBy;
  const viewMode = VALID_VIEW_MODES.has(rec.viewMode as IssueViewState["viewMode"])
    ? (rec.viewMode as IssueViewState["viewMode"])
    : defaultViewState.viewMode;
  const density = rec.density === "compact" || rec.density === "comfortable" ? rec.density : undefined;

  return {
    statuses: asStringArray(rec.statuses),
    priorities: asStringArray(rec.priorities),
    assignees: asStringArray(rec.assignees),
    labels: asStringArray(rec.labels),
    projects: asStringArray(rec.projects),
    sortField,
    sortDir,
    groupBy,
    viewMode,
    ...(density ? { density } : {}),
  };
}

export function loadSavedIssueViews(companyId?: string | null): SavedIssueView[] {
  const raw = readPaperworkStorageItem(savedViewsStorageKey(companyId));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: SavedIssueView[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string" || !rec.id.trim()) continue;
      if (typeof rec.name !== "string" || !rec.name.trim()) continue;
      const state = sanitizeSavedState(rec.state);
      if (!state) continue;
      valid.push({
        id: rec.id,
        name: rec.name.trim(),
        state,
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date(0).toISOString(),
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date(0).toISOString(),
      });
      if (valid.length >= MAX_SAVED_VIEWS) break;
    }
    return valid;
  } catch {
    return [];
  }
}

export function persistSavedIssueViews(companyId: string | null | undefined, views: SavedIssueView[]): void {
  writePaperworkStorageItem(savedViewsStorageKey(companyId), JSON.stringify(views.slice(0, MAX_SAVED_VIEWS)));
}

export function extractSavedViewState(viewState: IssuesSyncableViewState): SavedIssueViewState {
  return {
    statuses: [...viewState.statuses],
    priorities: [...viewState.priorities],
    assignees: [...viewState.assignees],
    labels: [...viewState.labels],
    projects: [...viewState.projects],
    sortField: viewState.sortField,
    sortDir: viewState.sortDir,
    groupBy: viewState.groupBy,
    viewMode: viewState.viewMode,
    ...(viewState.density !== undefined ? { density: viewState.density } : {}),
  };
}

function filtersMatch(a: SavedViewFilters, b: SavedViewFilters): boolean {
  return FILTER_FIELDS.every((field) => arraysEqual(a[field], b[field]));
}

export function isBuiltInPresetActive(preset: BuiltInIssuePreset, viewState: IssuesSyncableViewState): boolean {
  return filtersMatch(viewState, preset.filters);
}

export function toggleBuiltInPresetPatch(
  preset: BuiltInIssuePreset,
  viewState: IssuesSyncableViewState,
): Partial<IssuesSyncableViewState> {
  if (isBuiltInPresetActive(preset, viewState)) {
    return { statuses: [], priorities: [], assignees: [], labels: [], projects: [] };
  }
  return {
    statuses: [...preset.filters.statuses],
    priorities: [...preset.filters.priorities],
    assignees: [...preset.filters.assignees],
    labels: [...preset.filters.labels],
    projects: [...preset.filters.projects],
  };
}

export function isSavedViewActive(saved: SavedIssueView, viewState: IssuesSyncableViewState): boolean {
  return (
    filtersMatch(viewState, saved.state) &&
    viewState.sortField === saved.state.sortField &&
    viewState.sortDir === saved.state.sortDir &&
    viewState.groupBy === saved.state.groupBy &&
    viewState.viewMode === saved.state.viewMode &&
    (viewState.density ?? "comfortable") === (saved.state.density ?? "comfortable")
  );
}

export function savedViewToPatch(
  saved: SavedIssueView,
  current?: IssuesSyncableViewState,
): Partial<IssuesSyncableViewState> {
  const patch: Partial<IssuesSyncableViewState> = {
    statuses: [...saved.state.statuses],
    priorities: [...saved.state.priorities],
    assignees: [...saved.state.assignees],
    labels: [...saved.state.labels],
    projects: [...saved.state.projects],
    sortField: saved.state.sortField,
    sortDir: saved.state.sortDir,
    groupBy: saved.state.groupBy,
    viewMode: saved.state.viewMode,
  };
  if (saved.state.density !== undefined) {
    patch.density = saved.state.density;
  } else if (current?.density !== undefined && current.density !== "comfortable") {
    patch.density = "comfortable";
  }
  return patch;
}

function validateViewName(
  views: readonly SavedIssueView[],
  rawName: string,
  excludeId?: string,
): { name: string | null; error?: string } {
  const name = rawName.trim();
  if (!name) return { name: null, error: "View name is required." };
  if (name.length > MAX_VIEW_NAME_LENGTH) {
    return { name: null, error: `View name must be ${MAX_VIEW_NAME_LENGTH} characters or fewer.` };
  }
  const lower = name.toLowerCase();
  if (views.some((v) => v.id !== excludeId && v.name.toLowerCase() === lower)) {
    return { name: null, error: "A saved view with that name already exists." };
  }
  return { name };
}

export function createSavedIssueView(
  views: readonly SavedIssueView[],
  rawName: string,
  viewState: IssuesSyncableViewState,
): { views: SavedIssueView[]; created: SavedIssueView | null; error?: string } {
  const { name, error } = validateViewName(views, rawName);
  if (!name) return { views: [...views], created: null, error };
  const now = new Date().toISOString();
  const created: SavedIssueView = {
    id: `sv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    name,
    state: extractSavedViewState(viewState),
    createdAt: now,
    updatedAt: now,
  };
  return { views: [...views, created].slice(-MAX_SAVED_VIEWS), created };
}

export function renameSavedIssueView(
  views: readonly SavedIssueView[],
  id: string,
  rawName: string,
): { views: SavedIssueView[]; renamed: SavedIssueView | null; error?: string } {
  const { name, error } = validateViewName(views, rawName, id);
  if (!name) return { views: [...views], renamed: null, error };
  let renamed: SavedIssueView | null = null;
  const now = new Date().toISOString();
  const next = views.map((view) => {
    if (view.id !== id) return view;
    renamed = { ...view, name, updatedAt: now };
    return renamed;
  });
  return { views: next, renamed };
}

export function deleteSavedIssueView(views: readonly SavedIssueView[], id: string): SavedIssueView[] {
  return views.filter((view) => view.id !== id);
}
