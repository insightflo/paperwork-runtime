import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "@/lib/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { missionsApi, type MissionListFilters, type MissionListItem, type MissionStatus } from "../../api/missions";
import { agentsApi } from "../../api/agents";
import { api } from "../../api/client";
import { operatorDecisionsApi } from "../../api/operator-decisions";
import { useCompany } from "../../context/CompanyContext";
import { useDialog } from "../../context/DialogContext";
import { useBreadcrumbs } from "../../context/BreadcrumbContext";
import { useOptionalToast } from "../../context/ToastContext";
import { queryKeys } from "../../lib/queryKeys";
import { normalizeQueueItems, queueItemLabel } from "../QueuePanel";
import { formatMissionShortKey } from "./MissionFleetRadar";
import { filterAndSortMissions } from "./MissionsStatusFilterTabs";
import { getDefaultCreatedFrom, isServerMissionStatus, parsePositiveInt, splitMissionSort, useMissionsUrlSync } from "../../lib/missions-url-sync";
import { resolveMissionProgress } from "../../lib/mission-progress";
import {
  buildMissionAttentionIndex,
  buildMissionShortKeys,
  buildMissionWaitChips,
  isTypingTarget,
  pickPreviewRun,
  stepSelection,
} from "./missions-page-utils";

export function useMissionsPageState() {
  const { selectedCompanyId, canWrite = true } = useCompany();
  const { openNewMission } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const toast = useOptionalToast();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Permanent Live Inspector by default (Combo 4 58/42 Split View); toggleable via toolbar.
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [workflowFilter, setWorkflowFilter] = useState("all");
  const [localPage, setLocalPage] = useState(1);
  const [mutatingMissionId, setMutatingMissionId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const urlSync = useMissionsUrlSync(searchParams.toString());
  const { statusTab, searchQuery, sortValue, setStatusTab, setSearchQuery, setSortValue, resetUrlFilters } = urlSync;

  const rawStatusParam = searchParams.get("status");
  const statusFilter: MissionStatus | "all" = isServerMissionStatus(rawStatusParam) ? rawStatusParam : "all";
  const ownerAgentId = searchParams.get("ownerAgentId") ?? "all";
  const { sortBy, sortOrder } = splitMissionSort(sortValue);
  const from = searchParams.get("from") ?? getDefaultCreatedFrom();
  const to = searchParams.get("to") ?? "";
  const pageSize = parsePositiveInt(searchParams.get("pageSize"), 25);
  const page = parsePositiveInt(searchParams.get("page"), 1);

  useEffect(() => {
    setBreadcrumbs([{ label: "Missions" }]);
  }, [setBreadcrumbs]);

  const missionFilters = useMemo<MissionListFilters>(() => ({
    status: statusFilter !== "all" ? statusFilter : undefined,
    ownerAgentId: ownerAgentId !== "all" ? ownerAgentId : undefined,
    from: from || undefined, to: to || undefined, sortBy, sortOrder,
    limit: pageSize, offset: (page - 1) * pageSize,
  }), [from, ownerAgentId, page, pageSize, sortBy, sortOrder, statusFilter, to]);

  const { data: missions, isLoading, isFetching: isMissionsFetching, error, refetch: refetchMissions } = useQuery({
    queryKey: queryKeys.missions.list(selectedCompanyId!, missionFilters),
    queryFn: () => missionsApi.list(selectedCompanyId!, missionFilters),
    enabled: !!selectedCompanyId,
  });

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  // Fleet-wide missions + pending operator decisions / queue for escalation ticker.
  const { data: allMissions } = useQuery({
    queryKey: queryKeys.missions.list(selectedCompanyId!),
    queryFn: () => missionsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
  });
  const { data: pending } = useQuery({
    queryKey: queryKeys.operatorDecisions.list(selectedCompanyId!, "pending"),
    queryFn: () => operatorDecisionsApi.list(selectedCompanyId!, "pending", 50),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
    retry: false,
  });
  const { data: queueRaw } = useQuery({
    queryKey: ["ops-console-queue", selectedCompanyId!],
    queryFn: () => api.get<unknown>(`/companies/${selectedCompanyId}/ops-console/queue`),
    enabled: !!selectedCompanyId,
    refetchInterval: 15_000,
    retry: false,
  });
  const agentMap = useMemo(
    () => (agents ? Object.fromEntries(agents.map((a) => [a.id, a.name])) : {}),
    [agents],
  );
  const queueItems = useMemo(() => normalizeQueueItems(queueRaw), [queueRaw]);
  const pendingCards = useMemo(() => pending?.data ?? [], [pending]);

  // Identify missions that need immediate operator attention from pending decisions.
  const { attentionMissionIds, attentionReasons } = useMemo(
    () => buildMissionAttentionIndex(pendingCards),
    [pendingCards],
  );

  // Fleet-wide missions for live radar counts & status mosaic.
  const fleetMissions = useMemo(
    () => (allMissions && allMissions.length > 0 ? allMissions : (missions ?? [])),
    [allMissions, missions],
  );
  const shortKeyById = useMemo(
    () => buildMissionShortKeys(fleetMissions, missions ?? [], formatMissionShortKey),
    [fleetMissions, missions],
  );

  const hasClientRadarFilter = statusTab !== "all" || searchQuery.trim().length > 0 || workflowFilter !== "all";
  const hasUrlFilter = statusFilter !== "all" || ownerAgentId !== "all" || Boolean(to) ||
    (Boolean(searchParams.get("from")) && from !== getDefaultCreatedFrom());
  const hasAnyFilter = hasClientRadarFilter || hasUrlFilter;

  const filteredClientMissions = useMemo(() => filterAndSortMissions({
    hasClientFilter: hasClientRadarFilter, fleetMissions, pageMissions: missions ?? [], shortKeyById,
    radarFilters: { radarStatus: statusTab, searchQuery, workflowFilter },
    attentionMissionIds, agentMap, sortBy, sortOrder,
  }), [
    hasClientRadarFilter, fleetMissions, missions, shortKeyById, statusTab, searchQuery,
    workflowFilter, attentionMissionIds, agentMap, sortBy, sortOrder,
  ]);

  const activePage = hasClientRadarFilter ? localPage : page;
  const visibleMissions = useMemo(() => {
    if (!hasClientRadarFilter) return filteredClientMissions;
    const start = (localPage - 1) * pageSize;
    return filteredClientMissions.slice(start, start + pageSize);
  }, [hasClientRadarFilter, filteredClientMissions, localPage, pageSize]);
  const hasNextPage = hasClientRadarFilter
    ? localPage * pageSize < filteredClientMissions.length
    : (missions?.length ?? 0) >= pageSize;

  // Permanent Live Inspector selection: falls back to the top-priority visible mission for 0ms readiness.
  const activeMissionId = useMemo(() => {
    if (previewId) {
      const existsInVisible = visibleMissions.some((mission) => mission.id === previewId);
      const existsInFleet = fleetMissions.some((mission) => mission.id === previewId);
      if (existsInVisible || existsInFleet) return previewId;
    }
    return visibleMissions[0]?.id ?? null;
  }, [previewId, visibleMissions, fleetMissions]);

  const selectedMission = useMemo(() =>
    visibleMissions.find((mission) => mission.id === activeMissionId) ??
    fleetMissions.find((mission) => mission.id === activeMissionId) ?? null,
    [visibleMissions, fleetMissions, activeMissionId]);

  const { data: previewRuns, isLoading: previewLoading } = useQuery({
    queryKey: queryKeys.missions.workflowRuns(selectedMission?.id ?? ""),
    queryFn: () => missionsApi.listWorkflowRuns(selectedMission!.id),
    enabled: Boolean(selectedCompanyId) && inspectorOpen && Boolean(selectedMission),
  });
  const { data: previewIssues } = useQuery({
    queryKey: queryKeys.missions.issues(selectedMission?.id ?? ""),
    queryFn: () => missionsApi.listIssues(selectedMission!.id),
    enabled: Boolean(selectedCompanyId) && inspectorOpen && Boolean(selectedMission),
  });

  const previewRun = useMemo(() => pickPreviewRun(previewRuns), [previewRuns]);
  const runProgress = resolveMissionProgress(previewRun?.progress, previewRun?.status);
  const steps = previewRun?.steps ?? [];
  const linkedIssues = Array.isArray(previewIssues) ? previewIssues : [];

  const updateSearchParams = useCallback((updates: Record<string, string | null>, options?: { resetPage?: boolean }) => {
    const base = typeof window !== "undefined" && window.location.search ? window.location.search : searchParams;
    const params = new URLSearchParams(base);
    for (const [key, value] of Object.entries(updates)) {
      if (!value || value === "all") params.delete(key);
      else params.set(key, value);
    }
    if (options?.resetPage) params.delete("page");
    setSearchParams(params);
  }, [searchParams, setSearchParams]);

  const resetClientFilters = useCallback(() => {
    setWorkflowFilter("all");
    resetUrlFilters();
    setLocalPage(1);
    if (rawStatusParam !== null) updateSearchParams({ status: null }, { resetPage: true });
  }, [rawStatusParam, resetUrlFilters, updateSearchParams]);

  const refreshCurrentTab = () => {
    if (!selectedCompanyId) return;
    queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId) });
    void refetchMissions();
  };
  const handlePageChange = (nextPage: number) => {
    const safePage = Math.max(1, nextPage);
    if (hasClientRadarFilter) setLocalPage(safePage);
    else updateSearchParams({ page: String(safePage) });
  };
  const previewMission = useCallback((id: string | null) => {
    setActionError(null);
    setPreviewId(id);
    setInspectorOpen(true);
  }, []);

  const handleToggleMissionStatus = useCallback(async (mission: MissionListItem) => {
    if (!canWrite || !selectedCompanyId || mutatingMissionId) return;
    const nextStatus: MissionStatus = mission.status === "active" ? "paused" : "active";
    setActionError(null);
    setMutatingMissionId(mission.id);
    try {
      await missionsApi.update(mission.id, { status: nextStatus });
      await queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(selectedCompanyId) });
      void refetchMissions();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setActionError(message);
      toast?.pushToast({
        title: nextStatus === "paused" ? "미션 일시정지 실패" : "미션 재개 실패",
        body: message,
        tone: "error",
      });
    } finally {
      setMutatingMissionId(null);
    }
  }, [canWrite, selectedCompanyId, mutatingMissionId, queryClient, refetchMissions, toast]);

  const moveSelection = useCallback((delta: 1 | -1) => {
    const ids = visibleMissions.map((mission) => mission.id);
    previewMission(stepSelection(ids, activeMissionId, delta));
  }, [visibleMissions, activeMissionId, previewMission]);

  // ↑/↓ and j/k step across rows; / focuses search; Esc closes preview when focused inside it or on a row.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) {
        if (event.key === "Escape" && event.target === searchInputRef.current) {
          setSearchQuery("");
          setLocalPage(1);
          searchInputRef.current?.blur();
        }
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (!visibleMissions.length) return;
      if (event.key === "ArrowDown" || event.key === "j") {
        event.preventDefault();
        moveSelection(1);
      } else if (event.key === "ArrowUp" || event.key === "k") {
        event.preventDefault();
        moveSelection(-1);
      } else if (
        event.key === "Escape" &&
        inspectorOpen &&
        (event.target as Element | null)?.closest?.("[data-mission-preview],[data-mission-row]")
      ) {
        setInspectorOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspectorOpen, visibleMissions.length, moveSelection, setSearchQuery]);

  const waitCount = pendingCards.length + queueItems.length;
  const waitChips = buildMissionWaitChips(pendingCards, queueItems, queueItemLabel);

  return {
    selectedCompanyId, canWrite, openNewMission, searchInputRef,
    inspectorOpen, setInspectorOpen, workflowFilter, setWorkflowFilter, setLocalPage,
    mutatingMissionId, actionError, statusTab, searchQuery, sortValue,
    setStatusTab, setSearchQuery, setSortValue, rawStatusParam, statusFilter, ownerAgentId,
    from, to, pageSize, activePage, missions, agents, isLoading, isMissionsFetching, error,
    agentMap, fleetMissions, shortKeyById, attentionMissionIds, attentionReasons,
    hasClientRadarFilter, hasUrlFilter, hasAnyFilter, filteredClientMissions, visibleMissions,
    hasNextPage, activeMissionId, selectedMission, previewLoading, previewRun, runProgress,
    steps, linkedIssues, updateSearchParams, resetClientFilters, refreshCurrentTab,
    handlePageChange, previewMission, handleToggleMissionStatus, waitCount, waitChips,
  };
}
