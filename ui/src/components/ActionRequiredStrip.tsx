import { useMemo, type ReactNode } from "react";
import { Link } from "@/lib/router";
import { agentUrl } from "../lib/utils";
import type { Agent, DashboardSummary, Issue } from "@paperwork/shared";

const ACTION_CHIP = "inline-flex h-7 min-w-0 max-w-full sm:max-w-[16rem] items-center gap-1.5 truncate rounded-md border border-border bg-muted/40 px-2 text-xs text-foreground no-underline transition-colors hover:border-[var(--pw-token-warning)]/50 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Inline strip for anything waiting on the operator. Shown only when non-empty. */
export function ActionRequiredStrip({ data, agents, issues }: { data: DashboardSummary; agents?: Agent[]; issues?: Issue[] }) {
  const approvals = data.pendingApprovals + data.budgets.pendingApprovals;
  const erroredAgents = useMemo(
    () => (agents ?? []).filter((agent) => agent.status === "error"),
    [agents],
  );
  const blockedIssues = useMemo(
    () => issues
      ? issues.filter((issue) => issue.status === "blocked").sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      : [],
    [issues],
  );
  const chips: ReactNode[] = [];

  if (approvals > 0) {
    chips.push(
      <Link key="approvals" to="/approvals" className={ACTION_CHIP} title={`${plural(approvals, "approval")} waiting`}>
        <span className="font-mono font-semibold text-[var(--pw-token-warning-text)] tabular-nums">{approvals}</span>
        <span className="truncate">{approvals === 1 ? "approval waiting" : "approvals waiting"}</span>
      </Link>,
    );
  }
  if (data.budgets.activeIncidents > 0) {
    chips.push(
      <Link key="incidents" to="/costs" className={ACTION_CHIP} title={`Budget incidents · ${plural(data.budgets.pausedProjects, "work context")} paused`}>
        <span className="font-mono font-semibold text-[var(--pw-token-danger-text)] tabular-nums">{data.budgets.activeIncidents}</span>
        <span className="truncate">budget {data.budgets.activeIncidents === 1 ? "incident" : "incidents"} · {plural(data.budgets.pausedAgents, "agent")} paused{data.budgets.pausedProjects > 0 ? ` · ${plural(data.budgets.pausedProjects, "context")}` : ""}</span>
      </Link>,
    );
  }
  for (const agent of erroredAgents.slice(0, 2)) {
    chips.push(
      <Link key={`agent:${agent.id}`} to={agentUrl(agent)} className={ACTION_CHIP}>
        <span className="font-mono font-semibold text-[var(--pw-token-danger-text)]">error</span>
        <span className="truncate">{agent.name}</span>
      </Link>,
    );
  }
  if (erroredAgents.length === 0 && data.agents.error > 0) {
    chips.push(
      <Link key="agent-errors" to="/agents" className={ACTION_CHIP}>
        <span className="font-mono font-semibold text-[var(--pw-token-danger-text)] tabular-nums">{data.agents.error}</span>
        <span className="truncate">{data.agents.error === 1 ? "agent has" : "agents have"} errors</span>
      </Link>,
    );
  }
  for (const issue of blockedIssues.slice(0, 3)) {
    chips.push(
      <Link key={`issue:${issue.id}`} to={`/issues/${issue.identifier ?? issue.id}`} className={ACTION_CHIP} title={issue.title}>
        <span className="font-mono font-semibold text-[var(--pw-token-warning-text)]">{issue.identifier ?? issue.id.slice(0, 8)}</span>
        <span className="truncate">{issue.title}</span>
      </Link>,
    );
  }
  if (blockedIssues.length > 3 || (!issues && data.tasks.blocked > 0)) {
    const more = issues ? blockedIssues.length - 3 : data.tasks.blocked;
    chips.push(
      <Link key="blocked" to="/issues" className={ACTION_CHIP}>
        <span className="font-mono font-semibold text-[var(--pw-token-warning-text)] tabular-nums">{more}</span>
        <span className="truncate">blocked {more === 1 ? "work" : "work items"}</span>
      </Link>,
    );
  }
  if (chips.length === 0) return null;

  return (
    <section
      aria-label="Action required"
      data-testid="dashboard-action-required"
      className="tactile-card flex min-w-0 max-w-full flex-wrap items-center gap-2 overflow-hidden rounded-xl border border-[var(--pw-token-warning)]/40 bg-card px-3 py-2 text-foreground shadow-xs tabular-nums"
    >
      <span className="inline-flex shrink-0 items-center gap-2 text-xs font-semibold text-[var(--pw-token-warning-text)]">
        <span className="relative flex size-2" aria-hidden="true">
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-[var(--pw-token-warning)] opacity-60 motion-reduce:animate-none" />
          <span className="relative inline-flex size-2 rounded-full bg-[var(--pw-token-warning)]" />
        </span>
        Action required
      </span>
      {chips}
      <Link to="/inbox" className="ml-auto shrink-0 rounded-sm text-xs font-medium text-primary underline underline-offset-2 transition-colors hover:text-[var(--pw-token-warning-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Review in Inbox →
      </Link>
    </section>
  );
}
