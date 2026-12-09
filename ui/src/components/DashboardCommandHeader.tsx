import { useMemo } from "react";
import { Link } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleDot,
  DollarSign,
  Hourglass,
  Inbox,
  MessageSquare,
  PanelRightOpen,
  Rocket,
  ShieldCheck,
  UserRoundCheck,
} from "lucide-react";
import { api } from "../api/client";
import { dashboardApi } from "../api/dashboard";
import { missionsApi } from "../api/missions";
import { operatorDecisionsApi } from "../api/operator-decisions";
import { queryKeys } from "../lib/queryKeys";
import { formatCents } from "../lib/utils";
import { INSPECTOR_TOGGLE_EVENT } from "./PropertiesPanel";
import { normalizeQueueItems } from "./QueuePanel";

export interface CommandKpis {
  runningAgents: number;
  enabledAgents: number;
  inProgressTasks: number;
  blockedTasks: number;
  activeMissions: number;
  monthSpendCents: number;
  monthBudgetCents: number;
  waitCount: number;
}

export interface DashboardCommandHeaderProps {
  companyId: string;
  kpis?: CommandKpis;
  allCollapsed?: boolean;
  collapsedCount?: number;
  totalSections?: number;
  onExpandAll?: () => void;
  onCollapseAll?: () => void;
}

export function computeWaitCount(pendingDecisions: number, queuedWakeups: number): number {
  return pendingDecisions + queuedWakeups;
}

interface WaitEntry {
  id: string;
  label: string;
  tone: "question" | "approval" | "queue";
}

const TONE_CLASSES: Record<WaitEntry["tone"], string> = {
  question: "border-[var(--pw-amber)]/30 bg-[var(--pw-amber-soft)] text-[var(--pw-amber)]",
  approval: "border-destructive/30 bg-destructive/10 text-destructive",
  queue: "border-[var(--pw-cobalt)]/30 bg-[var(--pw-cobalt-soft)] text-[var(--pw-cobalt)]",
};

const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card";
const ACTION_PILL_CLASS = `inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground no-underline transition-colors hover:border-primary/45 hover:bg-card hover:text-foreground ${FOCUS_RING}`;
const KPI_TILE_CLASS = `block rounded-[10px] border border-border bg-secondary/60 px-3 py-2.5 no-underline text-inherit transition-colors hover:border-primary/45 hover:bg-card ${FOCUS_RING}`;

export function DashboardCommandHeader(props: DashboardCommandHeaderProps) {
  const { companyId, allCollapsed, collapsedCount, totalSections, onExpandAll, onCollapseAll } = props;

  const { data: summary, isError: summaryError } = useQuery({
    queryKey: queryKeys.dashboard(companyId),
    queryFn: () => dashboardApi.summary(companyId),
    enabled: !props.kpis && Boolean(companyId),
    refetchInterval: 30_000,
  });
  const { data: missionsList, isError: missionsError } = useQuery({
    queryKey: queryKeys.missions.list(companyId),
    queryFn: () => missionsApi.list(companyId),
    enabled: !props.kpis && Boolean(companyId),
    refetchInterval: 30_000,
  });
  const { data: pending } = useQuery({
    queryKey: queryKeys.operatorDecisions.list(companyId, "pending"),
    queryFn: () => operatorDecisionsApi.list(companyId, "pending", 50),
    refetchInterval: 30_000,
    retry: false,
  });
  const { data: queueRaw } = useQuery({
    queryKey: ["ops-console-queue", companyId],
    queryFn: () => api.get<unknown>(`/companies/${companyId}/ops-console/queue`),
    refetchInterval: 15_000,
    retry: false,
  });

  const hasSummary = Boolean(props.kpis || summary);
  const hasMissions = Boolean(props.kpis || missionsList);
  const summaryPlaceholderSub = summaryError ? "조회 실패" : "불러오는 중";

  const kpis: CommandKpis = props.kpis ?? {
    runningAgents: summary?.agents.running ?? 0,
    enabledAgents: summary
      ? summary.agents.active + summary.agents.running + summary.agents.paused + summary.agents.error
      : 0,
    inProgressTasks: summary?.tasks.inProgress ?? 0,
    blockedTasks: summary?.tasks.blocked ?? 0,
    activeMissions: missionsList?.filter((m) => m.status === "active").length ?? 0,
    monthSpendCents: summary?.costs.monthSpendCents ?? 0,
    monthBudgetCents: summary?.costs.monthBudgetCents ?? 0,
    waitCount: summary ? summary.pendingApprovals + summary.budgets.pendingApprovals : 0,
  };

  const queueItems = useMemo(() => normalizeQueueItems(queueRaw), [queueRaw]);
  const pendingCards = pending?.data ?? [];
  const waitCount = computeWaitCount(pendingCards.length, queueItems.length);
  const hasMore = Boolean(pending?.page?.nextCursor);
  const waitDisplay = pending ? `${waitCount}${hasMore ? "+" : ""}` : hasSummary ? String(kpis.waitCount) : "—";

  const waits = useMemo<WaitEntry[]>(() => {
    const entries: WaitEntry[] = pendingCards.slice(0, 6).map((d) => ({
      id: `d-${d.id}`,
      label: d.title,
      tone: d.interactionType === "action" ? "approval" : "question",
    }));
    for (const item of queueItems.slice(0, Math.max(0, 6 - entries.length))) {
      entries.push({
        id: `q-${item.id}`,
        label: item.payload?.message ?? item.prompt ?? item.reason ?? item.id,
        tone: "queue",
      });
    }
    return entries;
  }, [pendingCards, queueItems]);

  const tiles = [
    { icon: Bot, label: "가동 에이전트", value: hasSummary ? String(kpis.runningAgents) : "—", sub: hasSummary ? `${kpis.enabledAgents} 활성` : summaryPlaceholderSub, to: "/agents" },
    { icon: CircleDot, label: "진행 작업", value: hasSummary ? String(kpis.inProgressTasks) : "—", sub: hasSummary ? `${kpis.blockedTasks} 차단됨` : summaryPlaceholderSub, to: "/issues" },
    { icon: Rocket, label: "활성 미션", value: hasMissions ? String(kpis.activeMissions) : "—", sub: hasMissions ? "missions" : (missionsError ? "조회 실패" : "불러오는 중"), to: "/missions" },
    { icon: DollarSign, label: "월간 비용", value: hasSummary ? formatCents(kpis.monthSpendCents) : "—", sub: hasSummary ? (kpis.monthBudgetCents > 0 ? `예산 ${formatCents(kpis.monthBudgetCents)}` : "무제한") : summaryPlaceholderSub, to: "/costs" },
    { icon: Hourglass, label: "대기/차단 현황", value: waitDisplay, sub: pending ? `결정 ${pendingCards.length}${hasMore ? "+" : ""} · 큐 ${queueItems.length}` : (hasSummary ? "승인+큐" : summaryPlaceholderSub), to: "/human-operator" },
  ];

  const showSectionToggle = Boolean(onExpandAll || onCollapseAll);

  return (
    <section
      aria-label="명령 헤더"
      className="tactile-card space-y-3 rounded-xl border border-border bg-card p-3.5 tabular-nums text-card-foreground shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--pw-emerald)]/30 bg-[var(--pw-lime-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--pw-emerald)]">
          <Rocket className="size-3.5" aria-hidden="true" />
          실시간 운영 현황
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {showSectionToggle && (
            <button
              type="button"
              data-testid="dashboard-sections-toggle-all"
              aria-label={allCollapsed ? "모든 대시보드 섹션 펼치기" : "모든 대시보드 섹션 접기"}
              aria-pressed={Boolean(allCollapsed)}
              onClick={() => (allCollapsed ? onExpandAll?.() : onCollapseAll?.())}
              className={`${ACTION_PILL_CLASS} cursor-pointer`}
            >
              {allCollapsed ? (
                <ChevronsUpDown className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronsDownUp className="size-3.5" aria-hidden="true" />
              )}
              <span>{allCollapsed ? "모두 펼치기" : "모두 접기"}</span>
              {typeof collapsedCount === "number" && typeof totalSections === "number" && collapsedCount > 0 && (
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-foreground tabular-nums">
                  {collapsedCount}/{totalSections}
                </span>
              )}
            </button>
          )}
          <Link to="/human-operator" className={ACTION_PILL_CLASS}>
            <UserRoundCheck className="size-3.5" aria-hidden="true" />
            결정함{waitCount > 0 ? ` ${waitDisplay}` : ""}
          </Link>
          <Link to="/worktree/rules" className={ACTION_PILL_CLASS}>
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            Hermit Gate · 실행 규칙
          </Link>
          <Link to="/channels" className={ACTION_PILL_CLASS}>
            <MessageSquare className="size-3.5" aria-hidden="true" />
            채널 협업 보드
          </Link>
          <button
            type="button"
            onClick={() => typeof window !== "undefined" && window.dispatchEvent(new CustomEvent(INSPECTOR_TOGGLE_EVENT))}
            className={`${ACTION_PILL_CLASS} cursor-pointer max-md:hidden`}
          >
            <PanelRightOpen className="size-3.5" aria-hidden="true" />
            우측 인스펙터
          </button>
        </div>
      </div>

      <div className="pw-kpi-grid">
        {tiles.map((tile) => (
          <Link key={tile.label} to={tile.to} className={KPI_TILE_CLASS}>
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <tile.icon className="size-3.5 text-primary" aria-hidden="true" />
              {tile.label}
            </div>
            <div className="mt-1 text-lg font-semibold leading-none tabular-nums text-card-foreground">
              {tile.value}
            </div>
            <div className="mt-1 text-[10px] tabular-nums text-muted-foreground">{tile.sub}</div>
          </Link>
        ))}
      </div>

      {waits.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto rounded-[10px] border border-border bg-muted/60 px-2 py-1.5">
          <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
            <Inbox className="size-3.5" aria-hidden="true" />
            대기열
          </span>
          {waits.map((w) => (
            <Link
              key={w.id}
              to={w.tone === "queue" ? "/worktree/rules" : "/human-operator"}
              className={`shrink-0 max-w-56 truncate rounded-full border px-2 py-0.5 text-[10px] font-medium no-underline ${TONE_CLASSES[w.tone]} ${FOCUS_RING}`}
              title={w.label}
            >
              {w.label}
            </Link>
          ))}
          {waitCount > waits.length && (
            <Link to="/human-operator" className={`shrink-0 rounded-sm text-[10px] text-primary underline underline-offset-2 transition-colors hover:text-foreground ${FOCUS_RING}`}>
              +{waitCount - waits.length} 더 보기
            </Link>
          )}
        </div>
      )}

      <p className="text-[10px] text-muted-foreground">
        사이드바 경계를 드래그하면 뷰가 스냅됩니다 (compact · peek · expanded).
      </p>
    </section>
  );
}
