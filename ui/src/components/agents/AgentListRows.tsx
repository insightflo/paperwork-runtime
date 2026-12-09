import type { CSSProperties } from "react";
import { Link } from "@/lib/router";
import type { Agent } from "@paperwork/shared";
import type { OrgNode } from "../../api/agents";
import { StatusBadge } from "../StatusBadge";
import { AgentRowQuickActions } from "../AgentActionButtons";
import { agentStatusDot, agentStatusDotDefault } from "../../lib/status-colors";
import { relativeTime, cn, agentRouteRef, agentUrl } from "../../lib/utils";
import type { AgentLiveRunSummary } from "./AgentTelemetryCard";

/** Explicit column tracks for compact list / org views. */
const ROW_TRACKS =
  "grid grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-3 sm:grid-cols-[0.875rem_minmax(0,1fr)_7rem_5.75rem]";

export interface AgentRowActionHandlers {
  canWrite: boolean;
  busyAgentId?: string | null;
  onRun: (agentId: string) => void;
  onPause: (agentId: string) => void;
  onResume: (agentId: string) => void;
  onOpenLiveRun: (href: string) => void;
}

export interface AgentRowProps {
  agentId: string;
  to: string;
  name: string;
  sub: string;
  dot: string;
  adapter: string | null;
  executionAt: Date | string | null;
  status: string;
  live?: AgentLiveRunSummary;
  agentRef: string;
  style?: CSSProperties;
  actions?: AgentRowActionHandlers;
}

/** Fixed-track grid row for compact list / org views with non-navigating quick-actions. */
export function AgentRow({
  agentId,
  to,
  name,
  sub,
  dot,
  adapter,
  executionAt,
  status,
  live,
  agentRef,
  style,
  actions,
}: AgentRowProps) {
  const liveRunHref = live ? `/agents/${agentRef}/runs/${live.runId}` : undefined;

  return (
    <div
      style={style}
      data-agent-row={agentId}
      className="group flex w-full items-center gap-2 px-3.5 py-2.5 transition-colors hover:bg-muted/50 dark:hover:bg-muted"
    >
      <Link
        to={to}
        className={cn(
          ROW_TRACKS,
          "min-w-0 flex-1 rounded-sm text-left no-underline text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <span className="relative flex size-2.5" aria-hidden="true">
          <span className={cn("absolute inline-flex size-full rounded-full", dot)} />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{name}</span>
          <span className="truncate text-xs text-muted-foreground">{sub}</span>
        </span>
        <span
          title={adapter ?? undefined}
          className="hidden truncate font-mono text-xs text-muted-foreground sm:block"
        >
          {adapter ?? "—"}
        </span>
        <span
          title={executionAt ? new Date(executionAt).toLocaleString() : "최근 실행 기록 없음"}
          className="hidden min-w-0 flex-col text-right font-mono text-xs tabular-nums text-muted-foreground sm:flex"
        >
          <span className="text-[9px] font-medium uppercase text-muted-foreground/80">최근 실행</span>
          <span className="truncate">{executionAt ? relativeTime(executionAt) : "—"}</span>
        </span>
      </Link>

      <div className="flex shrink-0 items-center justify-end gap-1.5">
        {live && liveRunHref && (
          <LiveRunIndicator
            agentName={name}
            liveCount={live.liveCount}
            onOpen={() => actions?.onOpenLiveRun(liveRunHref)}
          />
        )}
        {actions && (
          <AgentRowQuickActions
            agentName={name}
            status={status}
            canWrite={actions.canWrite}
            busy={actions.busyAgentId === agentId}
            liveRunHref={liveRunHref}
            onRun={() => actions.onRun(agentId)}
            onPause={() => actions.onPause(agentId)}
            onResume={() => actions.onResume(agentId)}
            onOpenLiveRun={liveRunHref ? () => actions.onOpenLiveRun(liveRunHref) : undefined}
          />
        )}
        <StatusBadge status={status} />
      </div>
    </div>
  );
}

export interface OrgTreeNodeProps {
  node: OrgNode;
  depth: number;
  agentMap: Map<string, Agent>;
  liveRunByAgent: Map<string, AgentLiveRunSummary>;
  latestExecutionByAgent: ReadonlyMap<string, Date | string>;
  roleLabels: Readonly<Record<string, string>>;
  adapterLabels: Readonly<Record<string, string>>;
  actions?: AgentRowActionHandlers;
}

export function OrgTreeNode({
  node,
  depth,
  agentMap,
  liveRunByAgent,
  latestExecutionByAgent,
  roleLabels,
  adapterLabels,
  actions,
}: OrgTreeNodeProps) {
  const agent = agentMap.get(node.id);
  return (
    <div style={{ paddingLeft: depth * 24 }}>
      <AgentRow
        agentId={node.id}
        to={agent ? agentUrl(agent) : `/agents/${node.id}`}
        name={node.name}
        sub={roleLabels[node.role] ?? node.role}
        dot={agentStatusDot[node.status] ?? agentStatusDotDefault}
        adapter={agent ? adapterLabels[agent.adapterType] ?? agent.adapterType : null}
        executionAt={latestExecutionByAgent.get(node.id) ?? null}
        status={node.status}
        live={liveRunByAgent.get(node.id)}
        agentRef={agent ? agentRouteRef(agent) : node.id}
        actions={actions}
      />
      {node.reports.length > 0 && (
        <div className="ml-4 border-l border-border dark:border-white/[0.08]">
          {node.reports.map((child) => (
            <OrgTreeNode
              key={child.id}
              node={child}
              depth={depth + 1}
              agentMap={agentMap}
              liveRunByAgent={liveRunByAgent}
              latestExecutionByAgent={latestExecutionByAgent}
              roleLabels={roleLabels}
              adapterLabels={adapterLabels}
              actions={actions}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function LiveRunIndicator({
  agentName,
  liveCount,
  onOpen,
}: {
  agentName: string;
  liveCount: number;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={`${agentName} 실시간 실행 상세 열기 (${liveCount})`}
      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-emerald-700/12 px-2 py-0.5 text-[11px] font-medium tabular-nums text-emerald-700 transition-colors hover:bg-emerald-700/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-emerald-300/15 dark:text-emerald-300"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen();
      }}
    >
      <span className="relative flex size-2" aria-hidden="true">
        <span className="absolute inline-flex size-full motion-safe:animate-pulse rounded-full bg-emerald-700 opacity-75 dark:bg-emerald-300" />
        <span className="relative inline-flex size-2 rounded-full bg-emerald-700 dark:bg-emerald-300" />
      </span>
      실행 중{liveCount > 1 ? ` (${liveCount})` : ""}
    </button>
  );
}
