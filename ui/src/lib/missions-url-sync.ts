import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeMissionSort, type MissionSortField, type MissionSortOrder } from "./mission-sort";
import type { MissionStatus } from "../api/missions";

export type MissionStatusTab = "all" | "need" | "run" | "wait" | "done" | "cancelled";

export const MISSION_STATUS_TABS: readonly MissionStatusTab[] = [
  "all",
  "need",
  "run",
  "wait",
  "done",
  "cancelled",
];

export const MISSION_SORT_OPTIONS = [
  { value: "updatedAt:desc", label: "Recently updated" },
  { value: "updatedAt:asc", label: "Oldest updated" },
  { value: "createdAt:desc", label: "Recently created" },
  { value: "createdAt:asc", label: "Oldest created" },
  { value: "title:asc", label: "Title A-Z" },
  { value: "title:desc", label: "Title Z-A" },
  { value: "status:asc", label: "Status" },
] as const;

export const DEFAULT_MISSION_STATUS_TAB: MissionStatusTab = "all";
export const DEFAULT_MISSION_SORT = "updatedAt:desc";

export interface MissionUrlFilterState {
  status: MissionStatusTab;
  q: string;
  sort: string;
}

export const DEFAULT_MISSION_URL_STATE: MissionUrlFilterState = {
  status: DEFAULT_MISSION_STATUS_TAB,
  q: "",
  sort: DEFAULT_MISSION_SORT,
};

const VALID_SORT_VALUES = new Set<string>([
  ...MISSION_SORT_OPTIONS.map((option) => option.value),
  "status:desc",
]);

const SERVER_MISSION_STATUSES = new Set<string>([
  "planning",
  "active",
  "paused",
  "completed",
  "cancelled",
]);

export function isServerMissionStatus(value: string | null | undefined): value is MissionStatus {
  return typeof value === "string" && SERVER_MISSION_STATUSES.has(value);
}

const LEGACY_STATUS_TAB_ALIASES: Record<string, MissionStatusTab> = {
  blocked: "need",
  active: "run",
  planning: "wait",
  paused: "wait",
  completed: "done",
  failed: "cancelled",
};

export function parseMissionStatusTab(raw: string | null | undefined): MissionStatusTab {
  if (!raw) return DEFAULT_MISSION_STATUS_TAB;
  const normalized = raw.trim().toLowerCase();
  if (MISSION_STATUS_TABS.includes(normalized as MissionStatusTab)) {
    return normalized as MissionStatusTab;
  }
  return LEGACY_STATUS_TAB_ALIASES[normalized] ?? DEFAULT_MISSION_STATUS_TAB;
}

export function parseMissionSort(
  raw: string | null | undefined,
  fallbackSortBy?: string | null,
  fallbackSortOrder?: string | null,
): string {
  if (raw && VALID_SORT_VALUES.has(raw.trim())) return raw.trim();
  if (fallbackSortBy || fallbackSortOrder) {
    const { sortBy, sortOrder } = normalizeMissionSort(fallbackSortBy, fallbackSortOrder);
    return `${sortBy}:${sortOrder}`;
  }
  return DEFAULT_MISSION_SORT;
}

export function splitMissionSort(sort: string): { sortBy: MissionSortField; sortOrder: MissionSortOrder } {
  const [rawField, rawOrder] = sort.split(":");
  return normalizeMissionSort(rawField, rawOrder);
}

export function readMissionUrlState(search?: string): MissionUrlFilterState {
  const rawSearch = search !== undefined ? search : typeof window !== "undefined" ? window.location.search : "";
  const params = new URLSearchParams(rawSearch);
  return {
    status: parseMissionStatusTab(params.get("status")),
    q: params.get("q") ?? "",
    sort: parseMissionSort(params.get("sort"), params.get("sortBy"), params.get("sortOrder")),
  };
}

export function buildMissionUrlSearch(currentSearch: string, state: MissionUrlFilterState): string {
  const params = new URLSearchParams(currentSearch);
  const status = parseMissionStatusTab(state.status);
  const query = state.q.trim();
  const sort = parseMissionSort(state.sort);

  if (status !== DEFAULT_MISSION_STATUS_TAB) params.set("status", status);
  else params.delete("status");

  if (query.length > 0) params.set("q", query);
  else params.delete("q");

  if (sort !== DEFAULT_MISSION_SORT) params.set("sort", sort);
  else params.delete("sort");
  params.delete("sortBy");
  params.delete("sortOrder");

  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export function syncMissionUrlState(state: MissionUrlFilterState): void {
  if (typeof window === "undefined" || typeof window.history?.replaceState !== "function") return;
  const nextSearch = buildMissionUrlSearch(window.location.search, state);
  const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (nextUrl !== currentUrl) {
    window.history.replaceState(window.history.state, "", nextUrl);
  }
}

export function parsePositiveInt(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getDefaultCreatedFrom(): string {
  const date = new Date();
  date.setDate(date.getDate() - 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function useMissionsUrlSync(fallbackSearch?: string) {
  const [state, setState] = useState<MissionUrlFilterState>(() => {
    const windowSearch = typeof window !== "undefined" ? window.location.search : "";
    return readMissionUrlState(windowSearch || fallbackSearch || "");
  });
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const next = readMissionUrlState(window.location.search);
      stateRef.current = next;
      setState(next);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const updateUrlState = useCallback((patch: Partial<MissionUrlFilterState>) => {
    const prev = stateRef.current;
    const next: MissionUrlFilterState = {
      status: patch.status !== undefined ? parseMissionStatusTab(patch.status) : prev.status,
      q: patch.q !== undefined ? patch.q : prev.q,
      sort: patch.sort !== undefined ? parseMissionSort(patch.sort) : prev.sort,
    };
    stateRef.current = next;
    setState(next);
    syncMissionUrlState(next);
  }, []);

  return {
    statusTab: state.status,
    searchQuery: state.q,
    sortValue: state.sort,
    setStatusTab: useCallback((status: MissionStatusTab) => updateUrlState({ status }), [updateUrlState]),
    setSearchQuery: useCallback((q: string) => updateUrlState({ q }), [updateUrlState]),
    setSortValue: useCallback((sort: string) => updateUrlState({ sort }), [updateUrlState]),
    resetUrlFilters: useCallback(() => updateUrlState({ status: "all", q: "" }), [updateUrlState]),
  };
}
