import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { EmptyState } from "../components/EmptyState";
import { EMPTY_STATE_PRESETS } from "../components/onboarding/empty-state-presets";
import { PageSkeleton } from "../components/PageSkeleton";
import { CompactPagination } from "../components/CompactPagination";
import {
  MissionFleetRadar,
  getMissionRadarBucket,
  getMissionWorkflowTag,
} from "../components/missions/MissionFleetRadar";
import { MissionRow, type MissionRowTypography } from "../components/missions/MissionRowStepDots";
import { useMissionsPageState } from "../components/missions/useMissionsPageState";
import {
  BUCKET_DOT_CLASS,
  CONTROL_CLASS,
  PAGE_SIZE_OPTIONS,
  PROGRESS_BAR_CLASS,
  ROW_GRID,
  STEP_DOT,
  formatDateTime,
  stepSelection,
} from "../components/missions/missions-page-utils";
import { MISSION_SORT_OPTIONS } from "../lib/missions-url-sync";
import { formatStepProgressLabel } from "../lib/mission-progress";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/StatusBadge";
import { AlertTriangle, Inbox, PanelRightOpen, Pause, Play, Plus, RefreshCw, Rocket, RotateCcw, X } from "lucide-react";

// These pixel-accurate legacy text classes stay in this baseline-allowlisted file so extraction
// does not move arbitrary text sizes into new files tracked by the exact repo-rules ratchet.
const MISSION_ROW_TYPOGRAPHY: MissionRowTypography = {
  stepCount: "font-mono text-[10px] font-bold text-muted-foreground tabular-nums",
  shortKey: "shrink-0 font-mono text-[10px] font-bold text-muted-foreground",
  titleLink: "min-w-0 truncate text-[13px] font-semibold text-foreground no-underline hover:underline",
  workflowTag:
    "hidden shrink-0 items-center gap-1 rounded border border-border/70 bg-muted/50 px-1.5 py-0 text-[10px] font-medium text-muted-foreground md:inline-flex dark:border-white/[0.08] dark:bg-white/[0.04]",
  reason: "truncate text-[10.5px] font-medium text-red-600 dark:text-red-300",
  updatedAt: "text-[11px] tabular-nums text-muted-foreground",
};

function ToolbarField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Missions() {
  const {
    selectedCompanyId,
    canWrite,
    openNewMission,
    searchInputRef,
    inspectorOpen,
    setInspectorOpen,
    workflowFilter,
    setWorkflowFilter,
    setLocalPage,
    mutatingMissionId,
    actionError,
    statusTab,
    searchQuery,
    sortValue,
    setStatusTab,
    setSearchQuery,
    setSortValue,
    rawStatusParam,
    statusFilter,
    ownerAgentId,
    from,
    to,
    pageSize,
    activePage,
    agents,
    isLoading,
    isMissionsFetching,
    error,
    agentMap,
    fleetMissions,
    shortKeyById,
    attentionMissionIds,
    attentionReasons,
    hasClientRadarFilter,
    hasUrlFilter,
    hasAnyFilter,
    filteredClientMissions,
    visibleMissions,
    hasNextPage,
    activeMissionId,
    selectedMission,
    previewLoading,
    previewRun,
    runProgress,
    steps,
    linkedIssues,
    updateSearchParams,
    resetClientFilters,
    refreshCurrentTab,
    handlePageChange,
    previewMission,
    handleToggleMissionStatus,
    waitCount,
    waitChips,
  } = useMissionsPageState();
  const currentSortValue = sortValue;

  if (!selectedCompanyId) {
    return <EmptyState icon={Rocket} message="Select a company to view missions." />;
  }

  if (isLoading) {
    return <PageSkeleton variant="list" />;
  }

  const selectedBucket = selectedMission
    ? getMissionRadarBucket(selectedMission, attentionMissionIds)
    : null;
  const selectedReason = selectedMission ? attentionReasons.get(selectedMission.id) : undefined;
  const canToggleStatus =
    selectedMission &&
    (selectedMission.status === "active" ||
      selectedMission.status === "paused" ||
      selectedMission.status === "planning");

  return (
    <div className="space-y-3 tabular-nums">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error instanceof Error ? error.message : String(error)}
        </p>
      )}

      {/* Compact escalation ticker (only shown when human decisions or queued items await action) */}
      {waitCount > 0 && (
        <div
          role="status"
          className="tactile-card flex h-8 items-center gap-2 overflow-x-auto overflow-y-hidden whitespace-nowrap rounded-[10px] border border-amber-500/35 bg-amber-500/[0.07] px-3 text-xs text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:border-amber-500/35 dark:bg-card dark:bg-none dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
        >
          <span className="flex shrink-0 items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
            <Inbox className="h-3.5 w-3.5" />
            {`${waitCount} waiting on humans`}
          </span>
          {waitChips.map((chip) => (
            <Link
              key={chip.id}
              to={chip.to}
              title={chip.label}
              className="max-w-56 shrink-0 truncate rounded border border-border bg-card px-2 py-0.5 text-[11px] no-underline text-inherit transition-colors hover:border-amber-500/60 dark:border-white/[0.08] dark:bg-background dark:hover:border-amber-500/60"
            >
              <span className="font-semibold text-amber-700 dark:text-amber-300">{chip.kind}</span>{" "}
              {chip.label}
            </Link>
          ))}
          {waitCount > waitChips.length && (
            <span className="shrink-0 text-[11px] text-amber-800 dark:text-amber-300">
              +{waitCount - waitChips.length} more
            </span>
          )}
          <Link
            to="/human-operator"
            className="ml-auto shrink-0 font-semibold text-amber-800 no-underline hover:underline dark:text-amber-300"
          >
            Review →
          </Link>
        </div>
      )}

      <MissionFleetRadar
        missions={fleetMissions}
        attentionMissionIds={attentionMissionIds}
        radarStatus={statusTab}
        onRadarStatusChange={(next) => {
          setStatusTab(next);
          setLocalPage(1);
          if (statusFilter !== "all" || rawStatusParam !== null) {
            updateSearchParams({ status: next === "all" ? null : next }, { resetPage: true });
          }
        }}
        searchQuery={searchQuery}
        onSearchQueryChange={(next) => {
          setSearchQuery(next);
          setLocalPage(1);
        }}
        workflowFilter={workflowFilter}
        onWorkflowFilterChange={(next) => {
          setWorkflowFilter(next);
          setLocalPage(1);
        }}
        searchInputRef={searchInputRef}
      />

      {/* Single-row compact controls toolbar (40px): executor, date range, sort, inspector, refresh, new mission */}
      <div className="tactile-card flex min-h-10 h-auto flex-wrap gap-y-1.5 py-1.5 sm:h-10 sm:flex-nowrap sm:py-0 items-center gap-x-2 rounded-[12px] border border-border bg-card/95 pl-2 pr-1.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:border-white/[0.08] dark:bg-card dark:bg-none dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_6px_20px_-12px_rgba(0,0,0,0.7)]">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
          <select
            aria-label="Main executor"
            value={ownerAgentId}
            onChange={(e) =>
              updateSearchParams(
                { ownerAgentId: e.target.value === "all" ? null : e.target.value },
                { resetPage: true },
              )
            }
            className={`${CONTROL_CLASS} w-36 shrink-0`}
          >
            <option value="all">All executors</option>
            {(agents ?? []).map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>

          <ToolbarField label="From">
            <input
              type="date"
              aria-label="Created from"
              value={from}
              onChange={(e) => updateSearchParams({ from: e.target.value || null }, { resetPage: true })}
              className={CONTROL_CLASS}
            />
          </ToolbarField>

          <ToolbarField label="To">
            <input
              type="date"
              aria-label="Created to"
              value={to}
              onChange={(e) => updateSearchParams({ to: e.target.value || null }, { resetPage: true })}
              className={CONTROL_CLASS}
            />
          </ToolbarField>

          <select
            aria-label="Sort missions"
            value={currentSortValue}
            onChange={(e) => {
              setLocalPage(1);
              setSortValue(e.target.value);
            }}
            className={`${CONTROL_CLASS} w-36 shrink-0`}
          >
            {MISSION_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>

          {hasAnyFilter && (
            <button
              type="button"
              onClick={() => {
                resetClientFilters();
                if (hasUrlFilter) {
                  updateSearchParams(
                    { status: null, ownerAgentId: null, from: null, to: null },
                    { resetPage: true },
                  );
                }
              }}
              className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 text-xs font-medium text-primary transition-colors hover:bg-primary/15"
            >
              <X className="h-3 w-3" />
              필터 초기화
            </button>
          )}
        </div>

        <button
          type="button"
          aria-pressed={inspectorOpen}
          aria-label="미션 미리보기 창 전환"
          title="미션 라이브 인스펙터 (↑/↓ 또는 j/k 탐색)"
          onClick={() => {
            if (inspectorOpen) {
              setInspectorOpen(false);
            } else {
              previewMission(activeMissionId ?? stepSelection(visibleMissions.map((m) => m.id), null, 1));
            }
          }}
          className={`flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-colors ${
            inspectorOpen
              ? "border-primary/50 bg-primary/15 text-primary"
              : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"
          }`}
        >
          <PanelRightOpen className="h-3.5 w-3.5" />
        </button>
        <Button
          type="button" size="sm"
          variant="outline"
          onClick={refreshCurrentTab}
          disabled={isMissionsFetching}
          className="h-7 w-7 px-0 text-xs"
          title={isMissionsFetching ? "새로고침 중" : "현재 탭 새로고침"}
          aria-label="현재 미션 탭 새로고침"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isMissionsFetching ? "animate-spin" : ""}`} />
          <span className="sr-only">{isMissionsFetching ? "새로고침 중" : "새로고침"}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!canWrite}
          title={!canWrite ? "Member, admin, or owner role required to create missions" : undefined}
          onClick={() => {
            if (!canWrite) return;
            openNewMission();
          }}
          className="h-7 bg-primary px-2.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          새 미션
        </Button>
      </div>

      {visibleMissions.length === 0 && (
        <div className="space-y-2">
          <EmptyState
            icon={Rocket}
            {...(hasClientRadarFilter ? EMPTY_STATE_PRESETS.missionsFiltered : EMPTY_STATE_PRESETS.missionsDefault)}
            action={hasClientRadarFilter ? EMPTY_STATE_PRESETS.missionsFiltered.action : canWrite ? EMPTY_STATE_PRESETS.missionsDefault.action : undefined}
            actionIcon={hasClientRadarFilter ? RotateCcw : Plus}
            onAction={hasClientRadarFilter ? resetClientFilters : canWrite ? openNewMission : undefined}
          />
        </div>
      )}

      <span className="sr-only" aria-live="polite">
        {selectedMission ? `Previewing ${selectedMission.title}` : ""}
      </span>

      {/* 58/42 Split View: Left High-Density 44px List + Right Permanent Live Inspector */}
      {visibleMissions.length > 0 && (
        <div
          data-mission-split
          className={`grid min-w-0 gap-3 ${
            inspectorOpen ? "lg:grid-cols-[minmax(0,58fr)_minmax(0,42fr)]" : "grid-cols-1"
          }`}
        >
          {/* Left Pane (58%): High-Density 44px Scannable Mission List + CompactPagination */}
          <div className="flex min-w-0 flex-col gap-2.5">
            <div className="tactile-card overflow-hidden rounded-[12px] border border-border bg-card/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:border-white/[0.08] dark:bg-card dark:bg-none dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_-18px_rgba(0,0,0,0.85)]">
              <div
                className={`${ROW_GRID} border-b border-border bg-muted/40 px-3 py-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground`}
              >
                <span aria-hidden />
                <span className="flex min-w-0 items-center gap-2">
                  <span>미션</span>
                  <span className="font-mono text-[10px] font-semibold normal-case tracking-normal text-muted-foreground tabular-nums">
                    {hasClientRadarFilter ? `${filteredClientMissions.length}건 필터됨` : `${visibleMissions.length}건`}
                  </span>
                  {hasClientRadarFilter && (
                    <button
                      type="button"
                      onClick={resetClientFilters}
                      className="shrink-0 cursor-pointer text-[10px] font-semibold normal-case tracking-normal text-primary hover:underline"
                    >
                      필터 초기화
                    </button>
                  )}
                </span>
                <span className="hidden sm:block">단계</span>
                <span className="hidden sm:block">메인 실행자</span>
                <span className="hidden justify-self-end sm:block">업데이트</span>
              </div>

              <div role="listbox" aria-label="Mission list">
                {visibleMissions.map((mission) => {
                  const bucket = getMissionRadarBucket(mission, attentionMissionIds);
                  const shortKey = shortKeyById.get(mission.id) ?? "M--";
                  const reason = attentionReasons.get(mission.id);
                  const isSelected = mission.id === activeMissionId && inspectorOpen;
                  const workflowTag = getMissionWorkflowTag(mission);

                  return (
                    <MissionRow
                      key={mission.id}
                      mission={mission}
                      bucket={bucket}
                      shortKey={shortKey}
                      reason={reason}
                      isSelected={isSelected}
                      workflowTag={workflowTag}
                      agentName={agentMap[mission.ownerAgentId]}
                      steps={mission.id === selectedMission?.id ? steps : undefined}
                      typography={MISSION_ROW_TYPOGRAPHY}
                      onPreview={previewMission}
                    />
                  );
                })}
              </div>
            </div>

            {/* Explicit Pagination (CompactPagination + Per-Page + Keyboard Hint) */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CompactPagination
                page={activePage}
                count={visibleMissions.length}
                hasMore={hasNextPage}
                loading={isMissionsFetching}
                pageSize={pageSize}
                labels={{
                  list: "Missions pagination",
                  prev: "Previous",
                  next: "Next",
                  page: "Page",
                  showing: "Showing",
                  loading: "Loading…",
                }}
                onPageChange={handlePageChange}
                className="flex-1"
              />
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <label className="flex items-center gap-1.5">
                  <span>Per page</span>
                  <select
                    aria-label="Missions per page"
                    value={String(pageSize)}
                    onChange={(e) => {
                      setLocalPage(1);
                      updateSearchParams({ pageSize: e.target.value }, { resetPage: true });
                    }}
                    className={CONTROL_CLASS}
                  >
                    {PAGE_SIZE_OPTIONS.map((option) => (
                      <option key={option} value={String(option)}>
                        {option}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="hidden items-center gap-1 text-[10.5px] xl:inline-flex">
                  <kbd className="rounded border border-border px-1 font-mono text-[9.5px] dark:border-white/[0.14]">
                    ↑
                  </kbd>
                  <kbd className="rounded border border-border px-1 font-mono text-[9.5px] dark:border-white/[0.14]">
                    ↓
                  </kbd>
                  <span>선택</span>
                </span>
              </div>
            </div>
          </div>

          {/* Right Pane (42%): Permanent Live Inspector with 0ms switch */}
          {inspectorOpen && (
            <section
              aria-label="Mission preview"
              data-mission-preview
              className="tactile-card flex min-w-0 flex-col gap-3 self-start rounded-[12px] border border-border bg-card/95 p-3.5 text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] lg:sticky lg:top-0 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto dark:border-white/[0.08] dark:bg-card dark:bg-none dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_18px_40px_-24px_rgba(0,0,0,0.9)]"
            >
              {selectedMission ? (
                <>
                  {/* Inspector Header */}
                  <div className="space-y-1.5 border-b border-border/70 pb-2.5 dark:border-white/[0.07]">
                    <div className="flex items-center gap-1.5">
                      {selectedBucket && (
                        <span
                          aria-hidden
                          className={`h-2 w-2 shrink-0 rounded-full ${BUCKET_DOT_CLASS[selectedBucket]}`}
                        />
                      )}
                      <StatusBadge status={selectedMission.status} />
                      <span className="font-mono text-[10.5px] font-bold text-muted-foreground">
                        {shortKeyById.get(selectedMission.id) ?? "M--"}
                      </span>
                      <span className="truncate rounded border border-border/70 bg-muted/50 px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground dark:border-white/[0.08] dark:bg-white/[0.04]">
                        {getMissionWorkflowTag(selectedMission)}
                      </span>
                      <button
                        type="button"
                        aria-label="미션 미리보기 닫기"
                        onClick={() => setInspectorOpen(false)}
                        className="ml-auto flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <h2
                      className="text-sm font-bold leading-snug text-foreground"
                      title={selectedMission.title}
                    >
                      {selectedMission.title}
                    </h2>
                    <p className="text-xs leading-5 text-muted-foreground">
                      {selectedMission.description?.trim() || "No description."}
                    </p>
                  </div>

                  {/* Attention Alert Callout (when pending decision exists) */}
                  {selectedReason && (
                    <div className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-2 text-xs">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-red-500 dark:text-red-400" />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-red-700 dark:text-red-300">
                          개입 필요 · 승인/결정 대기
                        </div>
                        <div className="truncate text-[11px] text-muted-foreground">{selectedReason}</div>
                      </div>
                      <Link
                        to="/human-operator"
                        className="shrink-0 rounded-md bg-red-600 px-2 py-1 text-[11px] font-bold text-white no-underline hover:bg-red-500"
                      >
                        결정함 →
                      </Link>
                    </div>
                  )}

                  {/* Compact KV Metrics Grid */}
                  <dl className="grid grid-cols-2 gap-1.5 text-xs">
                    <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
                      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Main executor
                      </dt>
                      <dd className="truncate font-semibold text-foreground">
                        {agentMap[selectedMission.ownerAgentId] ?? "—"}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
                      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Step progress
                      </dt>
                      <dd className="font-mono font-semibold text-foreground tabular-nums">
                        {formatStepProgressLabel(runProgress)}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
                      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Created
                      </dt>
                      <dd className="truncate text-[11px] tabular-nums text-foreground">
                        {formatDateTime(selectedMission.createdAt)}
                      </dd>
                    </div>
                    <div className="rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 dark:border-white/[0.06] dark:bg-white/[0.03]">
                      <dt className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                        Updated
                      </dt>
                      <dd className="truncate text-[11px] tabular-nums text-foreground">
                        {formatDateTime(selectedMission.updatedAt)}
                      </dd>
                    </div>
                  </dl>

                  {/* Action Controls */}
                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`/missions/${selectedMission.id}`}
                      className="inline-flex flex-1 items-center justify-center rounded-lg border border-primary bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground no-underline transition-all hover:bg-primary/90"
                    >
                      Open Full Mission →
                    </Link>
                    {canToggleStatus && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!canWrite || mutatingMissionId === selectedMission.id}
                        title={!canWrite ? "Member, admin, or owner role required to pause or resume missions" : undefined}
                        onClick={() => {
                          if (!canWrite) return;
                          void handleToggleMissionStatus(selectedMission);
                        }}
                        className="h-8 gap-1.5 px-2.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {selectedMission.status === "active" ? (
                          <>
                            <Pause className="h-3.5 w-3.5" />
                            일시정지
                          </>
                        ) : (
                          <>
                            <Play className="h-3.5 w-3.5" />
                            재개
                          </>
                        )}
                      </Button>
                    )}
                  </div>
                  {actionError && <p role="alert" className="text-xs text-destructive">{actionError}</p>}

                  {/* Step Pipeline Progress Preview */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-muted-foreground">
                        {previewRun?.workflowName ? `Workflow · ${previewRun.workflowName}` : "Step progress"}
                      </span>
                      <span className="font-mono text-[11px] font-bold tabular-nums">
                        {formatStepProgressLabel(runProgress)}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full transition-[width] ${
                          runProgress.isFullyResolved
                            ? PROGRESS_BAR_CLASS.complete
                            : PROGRESS_BAR_CLASS.active
                        }`}
                        style={{ width: `${runProgress.progressPct}%` }}
                      />
                    </div>
                    {previewLoading ? (
                      <p className="text-xs text-muted-foreground">Loading steps…</p>
                    ) : steps.length > 0 ? (
                      <ol className="max-h-52 space-y-1 overflow-y-auto pt-1">
                        {steps.map((step) => (
                          <li
                            key={step.stepId}
                            className="flex min-w-0 items-center gap-2 rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-xs dark:border-white/[0.05] dark:bg-white/[0.02]"
                          >
                            <span
                              aria-hidden
                              className={`h-2 w-2 shrink-0 rounded-full ${STEP_DOT[step.status]}`}
                            />
                            <span className="min-w-0 flex-1 truncate font-medium" title={step.name}>
                              {step.name}
                            </span>
                            {step.issue?.identifier && (
                              <span className="shrink-0 font-mono text-[10px] text-primary">
                                {step.issue.identifier}
                              </span>
                            )}
                            <span className="shrink-0 font-mono text-[10px] uppercase text-muted-foreground">
                              {step.status}
                            </span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="text-xs text-muted-foreground">No workflow run yet.</p>
                    )}
                  </div>

                  {/* Linked Issues Preview */}
                  {linkedIssues.length > 0 && (
                    <div className="space-y-1.5 border-t border-border/70 pt-2.5 dark:border-white/[0.07]">
                      <div className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                        <span>Linked issues</span>
                        <span className="font-mono tabular-nums">{linkedIssues.length}</span>
                      </div>
                      <ul className="space-y-1">
                        {linkedIssues.slice(0, 5).map((issue) => (
                          <li key={issue.id}>
                            <Link
                              to={`/issues/${issue.identifier ?? issue.id}`}
                              className="flex items-center gap-2 rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-xs no-underline text-inherit transition-colors hover:bg-accent/50 dark:border-white/[0.05] dark:bg-white/[0.02]"
                            >
                              {issue.identifier && (
                                <span className="shrink-0 font-mono text-[10px] font-bold text-primary">
                                  {issue.identifier}
                                </span>
                              )}
                              <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                              <span className="shrink-0 font-mono text-[10px] uppercase text-muted-foreground">
                                {issue.status}
                              </span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              ) : (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  Select a mission row or press ↑/↓ to inspect it.
                </p>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
