import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronRight,
  Clock,
  Cpu,
  GitBranch,
  Layers,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
} from "lucide-react";
import {
  asStr,
  eventKindTone,
  formatDuration,
  formatShortTime,
  isWorkerActive,
  isWorkerQueued,
  statusDotClass,
  statusPillClass,
} from "./dgateMonitorFormat";
import {
  normalizeWorkers,
  resolvePayload,
  type DgateMonitorResponse,
  type NormalizedWorker,
} from "./dgateMonitorData";
import { normalizeAdapters, normalizeGates, normalizeOutcomes } from "./dgateMonitorGates";

export type { DgateMonitorResponse } from "./dgateMonitorData";

export interface DgateMonitorPanelProps {
  dgate?: DgateMonitorResponse | null;
  loading?: boolean;
  className?: string;
}

function WorkerCard({ worker }: { worker: NormalizedWorker }) {
  const active = isWorkerActive(worker.status);
  const spec = [worker.adapter, worker.model].filter(Boolean);

  const cardBody = (
    <div
      data-testid={`control-plane-worker-${worker.key}`}
      className={cn(
        "group flex flex-col justify-between gap-2 rounded-lg border border-border bg-muted/40 p-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] transition-colors dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]",
        worker.agentId && "hover:border-primary/40 hover:bg-card dark:hover:bg-accent",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 rounded border border-primary/35 bg-primary/10 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-primary">
            {worker.role}
          </span>
          <span className="truncate text-xs font-semibold text-foreground" title={worker.name}>
            {worker.name}
          </span>
        </div>

        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] font-medium",
            statusPillClass(worker.status),
          )}
        >
          <span className="relative flex h-1.5 w-1.5">
            {active && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75 dark:bg-emerald-300" />
            )}
            <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", statusDotClass(worker.status))} />
          </span>
          {worker.status}
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px] text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {spec.length > 0 ? (
            <span
              className="truncate rounded border border-border/70 bg-background/70 px-1.5 py-0.5 font-mono text-[9.5px] text-foreground/85 dark:bg-card"
              title={spec.join(" · ")}
            >
              {spec.join(" · ")}
            </span>
          ) : (
            <span className="font-mono text-[9.5px] text-muted-foreground">native-runtime</span>
          )}
          {worker.issueIdentifier && (
            <span className="rounded border border-border bg-card/80 px-1.5 py-0.5 font-mono text-[9.5px] text-muted-foreground ">
              {worker.issueIdentifier}
            </span>
          )}
        </div>

        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px] text-muted-foreground tabular-nums">
          <Clock className="h-2.5 w-2.5" />
          {formatDuration(worker.durationSec)}
        </span>
      </div>

      {worker.activity && (
        <p
          className="truncate rounded bg-muted/40 px-2 py-1 font-mono text-[10px] text-muted-foreground dark:bg-card"
          title={worker.activity}
        >
          {worker.activity}
        </p>
      )}
    </div>
  );

  if (worker.agentId) {
    return (
      <Link
        to={`/agents/${worker.agentId}`}
        className="block no-underline text-inherit focus:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded-lg"
      >
        {cardBody}
      </Link>
    );
  }

  return cardBody;
}

export function DgateMonitorPanel({
  dgate,
  loading = false,
  className,
}: DgateMonitorPanelProps) {
  if (loading) {
    return (
      <div
        className={cn(
          "tactile-card rounded-[12px] border border-border bg-card p-4 tabular-nums dark:[background-image:none]",
          className,
        )}
        aria-busy="true"
        aria-label="내부 통제 · 실행 관제 로딩 중"
      >
        <div className="mb-3 h-5 w-52 animate-pulse rounded bg-muted" />
        <div className="mb-4 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-16 animate-pulse rounded-lg border border-border bg-muted/50 dark:bg-background"
            />
          ))}
        </div>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <div className="h-44 animate-pulse rounded-lg border border-border bg-muted/50 dark:bg-background lg:col-span-8" />
          <div className="h-44 animate-pulse rounded-lg border border-border bg-muted/50 dark:bg-background lg:col-span-4" />
        </div>
      </div>
    );
  }

  const payload = resolvePayload(dgate);
  const { summary, snap, runHarness, timestamp: timestampStr, scope: scopeLabel, dbLive } = payload;
  const isStale = Boolean(dgate?.stale);
  const workers = normalizeWorkers(payload.workersRaw, snap);
  const gates = normalizeGates(payload.gatesRaw, summary, snap);
  const outcomes = normalizeOutcomes(payload.outcomesRaw, summary, workers);
  const adapters = normalizeAdapters(payload.adaptersRaw, payload.outcomesRaw, workers);
  const recentEvents = payload.eventsRaw;

  const runningWorkersCount =
    summary?.activeRuns ??
    summary?.runningWorkers ??
    workers.filter((w) => isWorkerActive(w.status)).length ??
    snap?.open_forks ??
    0;
  const queuedWorkersCount =
    summary?.queuedRuns ??
    summary?.queuedWorkers ??
    workers.filter((w) => isWorkerQueued(w.status)).length;
  const pendingGatesCount = gates.totalPending;
  const activeAgentsCount =
    summary?.activeAgents ??
    (workers.length > 0
      ? new Set(workers.filter((w) => isWorkerActive(w.status)).map((w) => w.agentId ?? w.name)).size
      : snap?.mapped_count ?? 0);
  const totalAgentsCount = summary?.totalAgents;

  const gateRows = [
    {
      key: "approvals",
      label: "승인 대기",
      sublabel: gates.topTitles.approvals ?? "Pending Approvals",
      count: gates.pendingApprovals,
      to: "/approvals",
      icon: CheckCircle2,
    },
    {
      key: "owner-decisions",
      label: "오너 의사결정",
      sublabel: gates.topTitles.ownerDecisions ?? "Owner Decisions",
      count: gates.ownerDecisions,
      to: "/human-operator",
      icon: UserCheck,
    },
    {
      key: "worktree-proposals",
      label: "워크트리 제안",
      sublabel: gates.topTitles.worktreeProposals ?? "Worktree Proposals",
      count: gates.worktreeProposals,
      to: "/worktree/proposals",
      icon: GitBranch,
    },
    {
      key: "budget-incidents",
      label: "예산 인시던트",
      sublabel: gates.topTitles.budgetIncidents ?? "Budget Incidents",
      count: gates.budgetIncidents,
      to: "/costs",
      icon: AlertTriangle,
    },
  ];

  const totalOutcomeBar = Math.max(outcomes.total, 1);
  const succeededPct = Math.round((outcomes.succeeded / totalOutcomeBar) * 100);
  const runningPct = Math.round((outcomes.running / totalOutcomeBar) * 100);
  const queuedPct = Math.round((outcomes.queued / totalOutcomeBar) * 100);
  const failedPct = Math.max(
    0,
    outcomes.total > 0 ? 100 - succeededPct - runningPct - queuedPct : 0,
  );

  return (
    <div
      data-testid="dgate-live-panel"
      className={cn(
        "tactile-card flex flex-col gap-4 rounded-[12px] border border-border bg-card p-4 tabular-nums shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:bg-card dark:[background-image:none] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_6px_24px_-10px_rgba(0,0,0,0.65)]",
        className,
      )}
    >
      {/* Top Control Plane Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold",
              isStale
                ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:border-amber-500/40 dark:text-amber-500"
                : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300",
            )}
          >
            <span className="relative flex h-1.5 w-1.5">
              {!isStale && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75 dark:bg-emerald-300" />
              )}
              <span
                className={cn(
                  "relative inline-flex h-1.5 w-1.5 rounded-full",
                  isStale ? "bg-amber-500" : "bg-emerald-500 dark:bg-emerald-300",
                )}
              />
            </span>
            {isStale ? "STALE" : "CONTROL PLANE LIVE"}
          </span>

          <span className="rounded border border-border/80 bg-muted/40 px-2 py-0.5 font-mono text-[10px] text-foreground dark:bg-background">
            {scopeLabel}
          </span>

          <span className="font-mono text-[11px] text-muted-foreground">
            {formatShortTime(timestampStr)}
          </span>
        </div>

        <div className="flex items-center gap-2 font-mono text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded border border-primary/35 bg-primary/10 px-2 py-0.5 text-primary">
            <ShieldCheck className="h-3 w-3" />
            PAPERWORK INTERNAL
          </span>
          <span className="rounded border border-border/80 bg-muted/30 px-2 py-0.5 text-foreground dark:bg-background">
            DB {dbLive ? "LIVE" : "SYNCING"}
          </span>
        </div>
      </div>

      {/* Top 4-cell KPI Strip */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4" data-testid="control-plane-kpi-strip">
        {/* KPI 1: 실행 중 워커 */}
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">실행 중 워커</span>
            <Cpu className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl font-bold tracking-tight text-foreground tabular-nums">
              {runningWorkersCount}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {queuedWorkersCount > 0 ? `대기 ${queuedWorkersCount}` : `전체 ${workers.length}`}
            </span>
          </div>
        </div>

        {/* KPI 2: 대기 통제 게이트 */}
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">대기 통제 게이트</span>
            <ShieldAlert
              className={cn(
                "h-3.5 w-3.5",
                pendingGatesCount > 0
                  ? "text-amber-600 dark:text-amber-500"
                  : "text-emerald-700 dark:text-emerald-300",
              )}
            />
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span
              className={cn(
                "text-xl font-bold tracking-tight tabular-nums",
                pendingGatesCount > 0 ? "text-amber-600 dark:text-amber-500" : "text-foreground",
              )}
            >
              {pendingGatesCount}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {pendingGatesCount > 0 ? "검토 필요" : "모두 정상"}
            </span>
          </div>
        </div>

        {/* KPI 3: 24h 성공률 */}
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">24h 성공률</span>
            <CheckCircle2 className="h-3.5 w-3.5 text-primary" />
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl font-bold tracking-tight text-foreground tabular-nums">
              {outcomes.successRate !== null ? `${outcomes.successRate}%` : "—"}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {outcomes.succeeded}/{outcomes.succeeded + outcomes.failed} 완료
            </span>
          </div>
        </div>

        {/* KPI 4: 활성 에이전트 */}
        <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">활성 에이전트</span>
            <Bot className="h-3.5 w-3.5 text-primary" />
          </div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-xl font-bold tracking-tight text-foreground tabular-nums">
              {activeAgentsCount}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {typeof totalAgentsCount === "number" ? `/ ${totalAgentsCount} 등록` : "실행 중"}
            </span>
          </div>
        </div>
      </div>

      {runHarness && (
        <div
          data-testid="control-plane-run-harness-strip"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 font-mono text-[10.5px] dark:bg-background"
        >
          <div className="flex flex-wrap items-center gap-2 text-foreground/85">
            <span className="font-semibold uppercase tracking-wider text-muted-foreground">
              24h Run Harness
            </span>
            <span>sharp {runHarness.routes.sharp}</span>
            <span>split {runHarness.routes.split}</span>
            <span>forced_split {runHarness.routes.forcedSplit}</span>
            <span>degrade_to_sharp {runHarness.routes.degradeToSharp}</span>
          </div>
          <div className="flex items-center gap-2 text-muted-foreground tabular-nums">
            <span>
              slices {runHarness.fanouts.slicesSucceeded}/{runHarness.fanouts.slicesTotal}
            </span>
            <span className="font-semibold text-foreground">
              {runHarness.fanouts.sliceSuccessRatePct !== null
                ? `${runHarness.fanouts.sliceSuccessRatePct}%`
                : "—"}
            </span>
          </div>
        </div>
      )}

      {/* Main Split Grid: Left/Main (Workers + 24h Outcomes/Routing) & Right/Control (Gates + Recent Events) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Left / Main Column */}
        <div className="flex flex-col gap-4 lg:col-span-8">
          {/* Active & Recent Agent Workers Grid */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Cpu className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" />
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Agent Workers Grid
                </h4>
              </div>
              <span className="font-mono text-[10px] text-muted-foreground">
                {runningWorkersCount} running · {workers.length} recent
              </span>
            </div>

            {workers.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border/70 bg-muted/15 px-4 py-6 text-center text-xs text-muted-foreground dark:bg-background">
                현재 실행 중이거나 최근 실행된 에이전트 워커가 없습니다.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {workers.slice(0, 8).map((worker) => (
                  <WorkerCard key={worker.key} worker={worker} />
                ))}
              </div>
            )}
          </div>

          {/* 24h Outcome & Provider Routing Bar */}
          <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3 dark:bg-background">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Layers className="h-3.5 w-3.5 text-primary" />
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  24h Outcome &amp; Provider Routing
                </h4>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                <span className="rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:border-emerald-400/30 dark:bg-emerald-500/15 dark:text-emerald-300">
                  성공 {outcomes.succeeded}
                </span>
                <span className="rounded border border-primary/35 bg-primary/10 px-1.5 py-0.5 text-primary">
                  실행 {outcomes.running}
                </span>
                <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:border-amber-500/35 dark:text-amber-500">
                  대기 {outcomes.queued}
                </span>
                <span className="rounded border border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 text-rose-600 dark:text-rose-400">
                  실패 {outcomes.failed}
                </span>
              </div>
            </div>

            {/* Stacked Outcome Bar */}
            <div
              className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
              role="img"
              aria-label={`24시간 실행 결과: 성공 ${outcomes.succeeded}, 실행 ${outcomes.running}, 대기 ${outcomes.queued}, 실패 ${outcomes.failed}`}
            >
              {outcomes.total > 0 && (
                <>
                  {outcomes.succeeded > 0 && (
                    <div
                      className="h-full bg-emerald-500 dark:bg-emerald-300"
                      style={{ width: `${succeededPct}%` }}
                    />
                  )}
                  {outcomes.running > 0 && (
                    <div
                      className="h-full bg-primary"
                      style={{ width: `${runningPct}%` }}
                    />
                  )}
                  {outcomes.queued > 0 && (
                    <div
                      className="h-full bg-amber-500"
                      style={{ width: `${queuedPct}%` }}
                    />
                  )}
                  {outcomes.failed > 0 && (
                    <div
                      className="h-full bg-rose-500 dark:bg-rose-400"
                      style={{ width: `${failedPct}%` }}
                    />
                  )}
                </>
              )}
            </div>

            {/* Per-Adapter / Provider Breakdown */}
            {adapters.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                {adapters.slice(0, 6).map((adapter) => (
                  <div
                    key={adapter.key}
                    className="rounded-md border border-border bg-card/80 px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10.5px]">
                      <span className="truncate font-mono font-semibold text-foreground" title={adapter.label}>
                        {adapter.label}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                        {adapter.runs} runs · {adapter.sharePct}%
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${Math.max(4, adapter.sharePct)}%` }}
                      />
                    </div>
                    {adapter.model && (
                      <p className="mt-1 truncate font-mono text-[9.5px] text-muted-foreground" title={adapter.model}>
                        {adapter.model}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">최근 24시간 어댑터 라우팅 집계 없음</p>
            )}
          </div>
        </div>

        {/* Right / Control Column */}
        <div className="flex flex-col gap-4 lg:col-span-4">
          {/* Internal Control Gates */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Internal Control Gates
                </h4>
              </div>
              <span className="font-mono text-[10px] text-muted-foreground">
                {pendingGatesCount} pending
              </span>
            </div>

            <div className="space-y-1.5">
              {gateRows.map((gate) => {
                const Icon = gate.icon;
                const hasPending = gate.count > 0;
                return (
                  <Link
                    key={gate.key}
                    to={gate.to}
                    data-testid={`control-gate-${gate.key}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-inherit no-underline shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] transition-colors hover:border-primary/40 hover:bg-card dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] dark:hover:bg-accent"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          hasPending
                            ? "text-amber-600 dark:text-amber-500"
                            : "text-muted-foreground",
                        )}
                      />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-foreground">{gate.label}</p>
                        <p className="truncate font-mono text-[9.5px] text-muted-foreground">
                          {gate.sublabel}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums",
                          hasPending
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:border-amber-500/40 dark:text-amber-500"
                            : "border-border bg-muted/40 text-muted-foreground dark:bg-card",
                        )}
                      >
                        {gate.count}
                      </span>
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/70" />
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>

          {/* Recent Control Events Live Feed */}
          <div className="flex flex-1 flex-col space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-muted-foreground" />
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Recent Control Events
                </h4>
              </div>
              <span className="font-mono text-[10px] text-muted-foreground">
                {recentEvents.length}
              </span>
            </div>

            {recentEvents.length > 0 ? (
              <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-muted/40 p-2.5 font-mono text-[10.5px] dark:bg-background">
                {recentEvents.slice(0, 15).map((ev, idx) => {
                  const ts = asStr(ev.timestamp ?? ev.ts ?? ev.createdAt ?? ev.at, "");
                  const kind = asStr(ev.kind ?? ev.type ?? ev.event ?? ev.action, "event");
                  const actor = asStr(ev.agentName ?? ev.actor, "");
                  const msg = asStr(ev.message ?? ev.summary ?? ev.detail, "");
                  return (
                    <div
                      key={asStr(ev.id, `${ts}-${idx}`)}
                      className="flex flex-col gap-0.5 border-b border-border/40 pb-1.5 last:border-b-0 last:pb-0"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            "shrink-0 rounded border px-1.5 py-0.2 text-[9px] font-semibold uppercase",
                            eventKindTone(kind),
                          )}
                        >
                          {kind}
                        </span>
                        {ts && (
                          <span className="shrink-0 text-[9.5px] text-muted-foreground tabular-nums">
                            {formatShortTime(ts)}
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[10.5px] text-foreground/85" title={msg || actor || "—"}>
                        {actor ? `${actor}: ` : ""}
                        {msg || "—"}
                      </p>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-border/70 bg-muted/15 px-3 py-4 text-center text-[11px] text-muted-foreground dark:bg-background">
                최근 통제 이벤트가 없습니다.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
