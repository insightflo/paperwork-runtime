import { useMemo, useRef, type KeyboardEvent } from "react";
import type { MissionListItem } from "../../api/missions";
import { cn } from "../../lib/utils";
import { sortMissions, type MissionSortField, type MissionSortOrder } from "../../lib/mission-sort";
import type { MissionStatusTab } from "../../lib/missions-url-sync";
import { matchesMissionRadarFilters, type MissionRadarFilterState } from "./MissionFleetRadar";

export interface MissionStatusTabMeta {
  key: MissionStatusTab;
  label: string;
  dotClass?: string;
  activeClass: string;
}

export const STATUS_FILTER_TABS: readonly MissionStatusTabMeta[] = [
  {
    key: "all",
    label: "All",
    activeClass: "border-border bg-secondary text-secondary-foreground font-semibold",
  },
  {
    key: "active",
    label: "Active",
    dotClass: "bg-[var(--pw-token-accent)]",
    activeClass:
      "border-[var(--pw-token-border-strong)] bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)] font-semibold",
  },
  {
    key: "blocked",
    label: "Blocked",
    dotClass: "bg-[var(--pw-token-warning)]",
    activeClass:
      "border-[var(--pw-token-warning)] bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)] font-semibold",
  },
  {
    key: "failed",
    label: "Failed",
    dotClass: "bg-[var(--pw-token-danger)]",
    activeClass:
      "border-[var(--pw-token-danger)] bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)] font-semibold",
  },
  {
    key: "completed",
    label: "Completed",
    dotClass: "bg-[var(--pw-token-success)]",
    activeClass:
      "border-[var(--pw-token-success)] bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)] font-semibold",
  },
];

export type MissionStatusTabCounts = Record<MissionStatusTab, number>;

export function getMissionStatusTab(
  mission: MissionListItem,
  attentionMissionIds: ReadonlySet<string>,
): Exclude<MissionStatusTab, "all"> {
  const rawStatus = String(mission.status);
  if (rawStatus === "failed" || rawStatus === "cancelled") return "failed";
  if (rawStatus === "completed") return "completed";
  if (rawStatus === "blocked" || rawStatus === "paused" || attentionMissionIds.has(mission.id)) {
    return "blocked";
  }
  return "active";
}

export function matchesMissionStatusTab(
  mission: MissionListItem,
  statusTab: MissionStatusTab,
  attentionMissionIds: ReadonlySet<string>,
): boolean {
  return statusTab === "all" || getMissionStatusTab(mission, attentionMissionIds) === statusTab;
}

export function countMissionsByStatusTab(
  missions: readonly MissionListItem[],
  attentionMissionIds: ReadonlySet<string>,
): MissionStatusTabCounts {
  const counts: MissionStatusTabCounts = { all: missions.length, active: 0, blocked: 0, failed: 0, completed: 0 };
  for (const mission of missions) {
    counts[getMissionStatusTab(mission, attentionMissionIds)] += 1;
  }
  return counts;
}

export interface FilterAndSortMissionsOptions {
  hasClientFilter: boolean;
  fleetMissions: readonly MissionListItem[];
  pageMissions: readonly MissionListItem[];
  shortKeyById: ReadonlyMap<string, string>;
  statusTab: MissionStatusTab;
  radarFilters: MissionRadarFilterState;
  attentionMissionIds: ReadonlySet<string>;
  agentMap: Record<string, string>;
  sortBy: MissionSortField;
  sortOrder: MissionSortOrder;
}

export function filterAndSortMissions(opts: FilterAndSortMissionsOptions): MissionListItem[] {
  const source = opts.hasClientFilter ? opts.fleetMissions : opts.pageMissions;
  const matched = opts.hasClientFilter
    ? source.filter(
        (mission) =>
          matchesMissionStatusTab(mission, opts.statusTab, opts.attentionMissionIds) &&
          matchesMissionRadarFilters(
            mission,
            opts.shortKeyById.get(mission.id) ?? "",
            opts.radarFilters,
            opts.attentionMissionIds,
            opts.agentMap,
          ),
      )
    : source;
  return sortMissions(matched, opts.sortBy, opts.sortOrder);
}

export interface MissionsStatusFilterTabsProps {
  missions: readonly MissionListItem[];
  attentionMissionIds: ReadonlySet<string>;
  value: MissionStatusTab;
  onChange: (next: MissionStatusTab) => void;
  className?: string;
}

export function MissionsStatusFilterTabs({
  missions,
  attentionMissionIds,
  value,
  onChange,
  className,
}: MissionsStatusFilterTabsProps) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const counts = useMemo(
    () => countMissionsByStatusTab(missions, attentionMissionIds),
    [missions, attentionMissionIds],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const lastIndex = STATUS_FILTER_TABS.length - 1;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = index === lastIndex ? 0 : index + 1;
    else if (event.key === "ArrowLeft") nextIndex = index === 0 ? lastIndex : index - 1;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = lastIndex;
    if (nextIndex === null) return;
    event.preventDefault();
    onChange(STATUS_FILTER_TABS[nextIndex].key);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Mission status tabs"
      data-mission-status-tabs
      className={cn(
        "flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card p-1 text-foreground tabular-nums",
        className,
      )}
    >
      {STATUS_FILTER_TABS.map((tab, index) => {
        const selected = value === tab.key;
        return (
          <button
            key={tab.key}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            data-status-tab={tab.key}
            onClick={() => onChange(tab.key)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs whitespace-nowrap transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              selected
                ? tab.activeClass
                : "border-transparent bg-transparent font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground",
            )}
          >
            {tab.dotClass && (
              <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", tab.dotClass)} />
            )}
            <span>{tab.label}</span>
            <span
              data-status-count={tab.key}
              className="rounded bg-muted/80 px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none tabular-nums text-current"
            >
              {counts[tab.key]}
            </span>
          </button>
        );
      })}
    </div>
  );
}
