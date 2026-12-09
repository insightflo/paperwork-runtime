import { useMemo, type RefObject } from "react";
import type { MissionListItem } from "../../api/missions";
import { Search, X } from "lucide-react";

export type RadarStatusBucket = "all" | "need" | "run" | "wait" | "done" | "cancelled";
export type MissionRadarBucket = Exclude<RadarStatusBucket, "all">;

export const RADAR_PRIORITY: Record<MissionRadarBucket, number> = {
  need: 0,
  run: 1,
  wait: 2,
  done: 3,
  cancelled: 4,
};

export interface RadarBucketMeta {
  key: RadarStatusBucket;
  label: string;
  dotClass: string;
  activeChipClass: string;
}

export const RADAR_CHIPS: readonly RadarBucketMeta[] = [
  {
    key: "all",
    label: "전체",
    dotClass: "bg-slate-400 dark:bg-slate-300",
    activeChipClass:
      "border-slate-400/70 bg-slate-900 text-white dark:border-white/30 dark:bg-white/12 dark:text-white",
  },
  {
    key: "need",
    label: "개입 필요",
    dotClass: "bg-red-500 dark:bg-red-400",
    activeChipClass: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
  },
  {
    key: "run",
    label: "실행 중",
    dotClass: "bg-cyan-500 dark:bg-cyan-400 animate-pulse",
    activeChipClass: "border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
  },
  {
    key: "wait",
    label: "대기",
    dotClass: "bg-amber-500 dark:bg-amber-400",
    activeChipClass: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  {
    key: "done",
    label: "완료",
    dotClass: "bg-emerald-500 dark:bg-emerald-400",
    activeChipClass:
      "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  },
  {
    key: "cancelled",
    label: "취소됨",
    dotClass: "bg-slate-400 dark:bg-slate-500",
    activeChipClass: "border-slate-400/50 bg-slate-500/10 text-slate-600 dark:text-slate-300",
  },
];

export const BUCKET_LABELS: Record<MissionRadarBucket, string> = {
  need: "개입 필요",
  run: "실행 중",
  wait: "대기",
  done: "완료",
  cancelled: "취소됨",
};

export function getMissionRadarBucket(
  mission: MissionListItem,
  attentionMissionIds: ReadonlySet<string>,
): MissionRadarBucket {
  if (attentionMissionIds.has(mission.id)) return "need";
  if (mission.status === "active") return "run";
  if (mission.status === "planning" || mission.status === "paused") return "wait";
  if (mission.status === "cancelled") return "cancelled";
  return "done";
}

export function getMissionWorkflowTag(mission: MissionListItem): string {
  return mission.project?.name?.trim() || "일반 미션";
}

export function formatMissionShortKey(index: number): string {
  return `M${String(index + 1).padStart(2, "0")}`;
}

export interface MissionRadarFilterState {
  radarStatus: RadarStatusBucket;
  searchQuery: string;
  workflowFilter: string;
}

export function matchesMissionRadarFilters(
  mission: MissionListItem,
  shortKey: string,
  filters: MissionRadarFilterState,
  attentionMissionIds: ReadonlySet<string>,
  agentMap: Record<string, string>,
): boolean {
  const bucket = getMissionRadarBucket(mission, attentionMissionIds);
  if (filters.radarStatus !== "all" && bucket !== filters.radarStatus) {
    return false;
  }
  const workflowTag = getMissionWorkflowTag(mission);
  if (filters.workflowFilter !== "all" && workflowTag !== filters.workflowFilter) {
    return false;
  }
  const q = filters.searchQuery.trim().toLowerCase();
  if (!q) return true;

  const ownerName = agentMap[mission.ownerAgentId] ?? "";
  return (
    mission.title.toLowerCase().includes(q) ||
    mission.id.toLowerCase().includes(q) ||
    shortKey.toLowerCase().includes(q) ||
    workflowTag.toLowerCase().includes(q) ||
    ownerName.toLowerCase().includes(q) ||
    (mission.description ?? "").toLowerCase().includes(q)
  );
}

export function sortMissionsByAttentionPriority(
  missions: readonly MissionListItem[],
  attentionMissionIds: ReadonlySet<string>,
): MissionListItem[] {
  return missions
    .map((mission, index) => ({
      mission,
      index,
      rank: RADAR_PRIORITY[getMissionRadarBucket(mission, attentionMissionIds)],
    }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index))
    .map((entry) => entry.mission);
}

export interface MissionFleetRadarProps {
  missions: MissionListItem[];
  attentionMissionIds: ReadonlySet<string>;
  radarStatus: RadarStatusBucket;
  onRadarStatusChange: (next: RadarStatusBucket) => void;
  searchQuery: string;
  onSearchQueryChange: (next: string) => void;
  workflowFilter: string;
  onWorkflowFilterChange: (next: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  hideStatusPills?: boolean;
}

export function MissionFleetRadar({
  missions,
  attentionMissionIds,
  radarStatus,
  onRadarStatusChange,
  searchQuery,
  onSearchQueryChange,
  workflowFilter,
  onWorkflowFilterChange,
  searchInputRef,
  hideStatusPills = false,
}: MissionFleetRadarProps) {
  const counts = useMemo(() => {
    const next: Record<RadarStatusBucket, number> = {
      all: missions.length,
      need: 0,
      run: 0,
      wait: 0,
      done: 0,
      cancelled: 0,
    };
    for (const mission of missions) {
      next[getMissionRadarBucket(mission, attentionMissionIds)] += 1;
    }
    return next;
  }, [missions, attentionMissionIds]);

  const workflows = useMemo(() => {
    const unique = new Set<string>();
    for (const mission of missions) {
      unique.add(getMissionWorkflowTag(mission));
    }
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [missions]);

  return (
    <section
      aria-label="Mission Fleet Radar"
      data-mission-radar
      className="tactile-card flex flex-wrap items-center gap-2 rounded-[12px] border border-border bg-card p-2.5 text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] tabular-nums dark:bg-none dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_28px_-18px_rgba(0,0,0,0.85)]"
    >
      {!hideStatusPills && (
        <div
          role="group"
          aria-label="Radar status filters"
          className="flex flex-wrap items-center gap-1"
        >
          {RADAR_CHIPS.map((chip) => {
            const active = radarStatus === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                data-radar-status={chip.key}
                aria-pressed={active}
                onClick={() => onRadarStatusChange(chip.key)}
                className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-bold transition-all whitespace-nowrap ${
                  active
                    ? chip.activeChipClass
                    : "border-transparent bg-muted text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                {chip.key !== "all" && (
                  <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${chip.dotClass}`} />
                )}
                <span>{chip.label}</span>
                <span className="font-mono text-[11px] font-extrabold tabular-nums">
                  {counts[chip.key]}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="relative min-w-[180px] flex-1 max-w-xs">
        <Search
          aria-hidden
          className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <input
          ref={searchInputRef}
          type="text"
          aria-label="Search missions"
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          placeholder="미션 ID · 제목 · 워크플로 검색"
          className="h-7 w-full rounded-lg border border-border bg-muted/40 pl-8 pr-7 text-xs font-medium text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-primary focus:bg-card focus:ring-2 focus:ring-primary/20 dark:bg-card"
        />
        {searchQuery ? (
          <button
            type="button"
            aria-label="Clear mission search"
            onClick={() => onSearchQueryChange("")}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        ) : (
          <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-border bg-card px-1 font-mono text-[9px] text-muted-foreground sm:inline dark:bg-muted">
            /
          </kbd>
        )}
      </div>

      <select
        aria-label="Filter by workflow"
        value={workflowFilter}
        onChange={(e) => onWorkflowFilterChange(e.target.value)}
        className="h-7 max-w-[190px] cursor-pointer rounded-lg border border-border bg-muted/40 px-2.5 text-xs font-semibold text-foreground outline-none transition-colors focus:border-primary focus:bg-card dark:bg-card"
      >
        <option value="all">워크플로: 전체</option>
        {workflows.map((wf) => (
          <option key={wf} value={wf}>
            {wf}
          </option>
        ))}
      </select>

      <div className="ml-auto hidden items-center gap-2.5 text-[10px] font-semibold text-muted-foreground xl:flex">
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-red-500 dark:bg-red-400" />
          개입 경고
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-cyan-500 dark:bg-cyan-400 animate-pulse" />
          실행 맥동
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
          대기
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" />
          완료
        </span>
        <span className="inline-flex items-center gap-1">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-slate-400 dark:bg-slate-500" />
          취소
        </span>
      </div>
    </section>
  );
}
