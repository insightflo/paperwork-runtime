import { useEffect, useRef } from "react";
import {
  defaultViewState,
  priorityOrder,
  statusOrder,
  type IssueViewState,
} from "../components/issuesListView";

export type IssuesDensity = "comfortable" | "compact";

export type IssuesSyncableViewState = IssueViewState & {
  density?: IssuesDensity;
};

export const ISSUES_URL_PARAM_KEYS = [
  "status", "priority", "assignee", "label", "project",
  "sort", "dir", "group", "view", "density",
] as const;

const VALID_STATUSES = new Set<string>(statusOrder);
const VALID_PRIORITIES = new Set<string>(priorityOrder);
const VALID_SORT_FIELDS = new Set<IssueViewState["sortField"]>(["status", "priority", "title", "created", "updated"]);
const VALID_SORT_DIRS = new Set<IssueViewState["sortDir"]>(["asc", "desc"]);
const VALID_GROUP_BY = new Set<IssueViewState["groupBy"]>(["status", "priority", "assignee", "none"]);
const VALID_VIEW_MODES = new Set<IssueViewState["viewMode"]>(["list", "board"]);
const VALID_DENSITIES = new Set<IssuesDensity>(["comfortable", "compact"]);

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return new URLSearchParams(search instanceof URLSearchParams ? search.toString() : search);
}

function dedupeStrings(values: readonly string[], allowSet?: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || (allowSet && !allowSet.has(trimmed)) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseListParam(params: URLSearchParams, key: string, allowSet?: ReadonlySet<string>): string[] {
  const raw = params.get(key);
  return raw ? dedupeStrings(raw.split(","), allowSet) : [];
}

function parseEnumParam<T extends string>(params: URLSearchParams, key: string, valid: ReadonlySet<T>, fallback: T): T {
  const raw = params.get(key)?.trim() as T | undefined;
  return raw && valid.has(raw) ? raw : fallback;
}

/** True when the query string includes at least one non-empty Work list filter/view param. */
export function hasIssuesUrlParams(search: string | URLSearchParams): boolean {
  const params = toSearchParams(search);
  return ISSUES_URL_PARAM_KEYS.some((key) => {
    const value = params.get(key);
    return value !== null && value.trim().length > 0;
  });
}

/** Parses Work list params from URL query string; omitted params resolve to defaults. */
export function parseIssuesUrlParams(
  search: string | URLSearchParams,
  currentState?: Pick<IssuesSyncableViewState, "density">,
): Partial<IssuesSyncableViewState> {
  const params = toSearchParams(search);
  const rawDensity = params.get("density")?.trim() as IssuesDensity | undefined;
  const parsedDensity = rawDensity && VALID_DENSITIES.has(rawDensity) ? rawDensity : undefined;

  const patch: Partial<IssuesSyncableViewState> = {
    statuses: parseListParam(params, "status", VALID_STATUSES),
    priorities: parseListParam(params, "priority", VALID_PRIORITIES),
    assignees: parseListParam(params, "assignee"),
    labels: parseListParam(params, "label"),
    projects: parseListParam(params, "project"),
    sortField: parseEnumParam(params, "sort", VALID_SORT_FIELDS, defaultViewState.sortField),
    sortDir: parseEnumParam(params, "dir", VALID_SORT_DIRS, defaultViewState.sortDir),
    groupBy: parseEnumParam(params, "group", VALID_GROUP_BY, defaultViewState.groupBy),
    viewMode: parseEnumParam(params, "view", VALID_VIEW_MODES, defaultViewState.viewMode),
  };

  if (parsedDensity !== undefined) {
    patch.density = parsedDensity;
  } else if (currentState?.density !== undefined && currentState.density !== "comfortable") {
    patch.density = "comfortable";
  }
  return patch;
}

/** Serializes Work list state to URLSearchParams, omitting defaults and preserving unrelated params. */
export function serializeIssuesUrlParams(
  state: IssuesSyncableViewState,
  existingSearch: string | URLSearchParams = "",
): URLSearchParams {
  const params = toSearchParams(existingSearch);
  for (const key of ISSUES_URL_PARAM_KEYS) params.delete(key);

  const listEntries: Array<[string, readonly string[], ReadonlySet<string> | undefined]> = [
    ["status", state.statuses, VALID_STATUSES],
    ["priority", state.priorities, VALID_PRIORITIES],
    ["assignee", state.assignees, undefined],
    ["label", state.labels, undefined],
    ["project", state.projects, undefined],
  ];
  for (const [key, values, allowSet] of listEntries) {
    const clean = dedupeStrings(values, allowSet);
    if (clean.length > 0) params.set(key, clean.join(","));
  }

  if (state.sortField !== defaultViewState.sortField && VALID_SORT_FIELDS.has(state.sortField)) {
    params.set("sort", state.sortField);
  }
  if (state.sortDir !== defaultViewState.sortDir && VALID_SORT_DIRS.has(state.sortDir)) {
    params.set("dir", state.sortDir);
  }
  if (state.groupBy !== defaultViewState.groupBy && VALID_GROUP_BY.has(state.groupBy)) {
    params.set("group", state.groupBy);
  }
  if (state.viewMode !== defaultViewState.viewMode && VALID_VIEW_MODES.has(state.viewMode)) {
    params.set("view", state.viewMode);
  }
  if (state.density && state.density !== "comfortable" && VALID_DENSITIES.has(state.density)) {
    params.set("density", state.density);
  }
  return params;
}

function syncableSignature(state: IssuesSyncableViewState): string {
  return JSON.stringify([
    dedupeStrings(state.statuses, VALID_STATUSES),
    dedupeStrings(state.priorities, VALID_PRIORITIES),
    dedupeStrings(state.assignees),
    dedupeStrings(state.labels),
    dedupeStrings(state.projects),
    state.sortField,
    state.sortDir,
    state.groupBy,
    state.viewMode,
    state.density ?? "comfortable",
  ]);
}

export function syncIssuesStateToUrl(state: IssuesSyncableViewState): void {
  if (typeof window === "undefined") return;
  const query = serializeIssuesUrlParams(state, window.location.search).toString();
  const nextUrl = `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl === currentUrl) return;
  try {
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments.
  }
}

/**
 * Router-free bidirectional URL sync for Work list view state.
 * Never overwrites localStorage-hydrated state on mount when URL has no Work params.
 */
export function useIssuesUrlSync(
  viewState: IssuesSyncableViewState,
  onUpdateView: (patch: Partial<IssuesSyncableViewState>) => void,
): void {
  const hydratedRef = useRef(false);
  const prevSigRef = useRef<string | null>(null);
  const skipNextPushSigRef = useRef<string | null>(null);
  const viewStateRef = useRef(viewState);
  const onUpdateViewRef = useRef(onUpdateView);
  viewStateRef.current = viewState;
  onUpdateViewRef.current = onUpdateView;

  const sig = syncableSignature(viewState);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      prevSigRef.current = sig;
      if (hasIssuesUrlParams(window.location.search)) {
        const patch = parseIssuesUrlParams(window.location.search, viewStateRef.current);
        const nextSig = syncableSignature({ ...viewStateRef.current, ...patch });
        if (nextSig !== sig) {
          skipNextPushSigRef.current = nextSig;
          onUpdateViewRef.current(patch);
        }
      }
      return;
    }

    if (sig === prevSigRef.current) return;
    prevSigRef.current = sig;
    if (skipNextPushSigRef.current === sig) {
      skipNextPushSigRef.current = null;
      return;
    }
    skipNextPushSigRef.current = null;
    syncIssuesStateToUrl(viewStateRef.current);
  }, [sig]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const current = viewStateRef.current;
      const patch = parseIssuesUrlParams(window.location.search, current);
      const nextSig = syncableSignature({ ...current, ...patch });
      if (nextSig !== syncableSignature(current)) {
        skipNextPushSigRef.current = nextSig;
        onUpdateViewRef.current(patch);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
}
