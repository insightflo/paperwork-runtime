import type { MissionListItem, MissionWorkflowRun, MissionWorkflowStep } from "../../api/missions";
import type { QueuedWakeupItem } from "../QueuePanel";
import type { MissionRadarBucket } from "./MissionFleetRadar";

export const PAGE_SIZE_OPTIONS = [10, 25, 50] as const;

export const PROGRESS_BAR_CLASS = {
  complete: "bg-emerald-500 dark:bg-emerald-400",
  active: "bg-cyan-500 dark:bg-cyan-400",
} as const;

export const BUCKET_DOT_CLASS: Record<MissionRadarBucket, string> = {
  need: "bg-red-500 dark:bg-red-400 animate-pulse",
  run: "bg-cyan-500 dark:bg-cyan-400 animate-pulse",
  wait: "bg-amber-500 dark:bg-amber-400",
  done: "bg-emerald-500 dark:bg-emerald-400",
  cancelled: "bg-muted-foreground/70",
};

export const STEP_DOT: Record<MissionWorkflowStep["status"], string> = {
  completed: "bg-emerald-500 dark:bg-emerald-400",
  running: "bg-cyan-500 dark:bg-cyan-400 animate-pulse",
  failed: "bg-red-500 dark:bg-red-400 animate-pulse",
  skipped: "bg-muted-foreground/70",
  pending: "bg-muted-foreground/30",
};

export const CONTROL_CLASS =
  "h-7 rounded-md border border-border bg-muted/40 px-2 text-xs text-foreground outline-none transition-colors focus:border-primary focus:bg-card dark:bg-card";

export const ROW_GRID =
  "grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2.5 sm:grid-cols-[10px_minmax(0,1fr)_5.5rem_7.5rem_7.75rem]";

export function formatDateTime(date: Date | string | null | undefined): string {
  if (!date) return "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(date));
}

export function formatCompactTime(date: Date | string | null | undefined): string {
  if (!date) return "—";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(date));
}

/** Latest workflow run for the preview pane, preferring a run that is still pending/running. */
export function pickPreviewRun(runs: MissionWorkflowRun[] | undefined): MissionWorkflowRun | null {
  if (!runs?.length) return null;
  const latest = [...runs].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
  return latest.find((run) => run.status === "running" || run.status === "pending") ?? latest[0];
}

/** Step over visible rows; clamps at both ends and enters from the first/last row. */
export function stepSelection(ids: string[], current: string | null, delta: 1 | -1): string | null {
  if (ids.length === 0) return null;
  const index = current ? ids.indexOf(current) : -1;
  if (index === -1) return delta === 1 ? ids[0] : ids[ids.length - 1];
  return ids[Math.min(ids.length - 1, Math.max(0, index + delta))];
}

export function isTypingTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element && (element.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName)));
}


export interface MissionAttentionSource {
  title: string;
  sourceContext?: { missionId?: string | null } | null;
  continuation?: { missionId?: string | null } | null;
}

/** Index missions that need immediate operator attention from pending decisions. */
export function buildMissionAttentionIndex(cards: readonly MissionAttentionSource[]) {
  const ids = new Set<string>();
  const reasons = new Map<string, string>();
  for (const card of cards) {
    const missionId = card.sourceContext?.missionId ?? card.continuation?.missionId ?? null;
    if (missionId) {
      ids.add(missionId);
      if (!reasons.has(missionId)) reasons.set(missionId, card.title);
    }
  }
  return { attentionMissionIds: ids, attentionReasons: reasons };
}

/** Stable row short keys, preferring fleet order and preserving page-order fallbacks. */
export function buildMissionShortKeys(
  fleetMissions: readonly MissionListItem[],
  pageMissions: readonly MissionListItem[],
  formatShortKey: (index: number) => string,
) {
  const map = new Map<string, string>();
  fleetMissions.forEach((mission, idx) => map.set(mission.id, formatShortKey(idx)));
  pageMissions.forEach((mission, idx) => {
    if (!map.has(mission.id)) map.set(mission.id, formatShortKey(idx));
  });
  return map;
}

/** Compact escalation ticker chips for pending human decisions and queued wakeups. */
export function buildMissionWaitChips(
  pendingCards: readonly { id: string; title: string }[],
  queueItems: readonly QueuedWakeupItem[],
  queueLabel: (item: QueuedWakeupItem) => string,
) {
  return [
    ...pendingCards.slice(0, 6).map((card) => ({
      id: `decision-${card.id}`,
      kind: "Decision",
      label: card.title,
      to: "/human-operator",
    })),
    ...queueItems.slice(0, 6).map((item) => ({
      id: `queue-${item.id}`,
      kind: "Queued",
      label: queueLabel(item),
      to: "/worktree/rules",
    })),
  ];
}
