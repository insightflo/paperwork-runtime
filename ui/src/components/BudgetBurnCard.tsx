import { Link } from "@/lib/router";
import { agentUrl, formatCents } from "../lib/utils";
import type { Agent } from "@paperwork/shared";
import { RollingNumber } from "./RollingNumber";

export function budgetUtilization(spent: number, budget: number): number | null {
  if (budget <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((spent / budget) * 100)));
}

export function budgetUtilizationTone(percent: number): string {
  if (percent >= 100) return "bg-[var(--pw-token-danger)]";
  if (percent >= 80) return "bg-[var(--pw-token-warning)]";
  return "bg-[var(--pw-token-success)]";
}

const CARD_CLASS = "tactile-card min-w-0 overflow-hidden border border-border bg-card tabular-nums text-card-foreground";
const BAR_TRACK_CLASS = "h-1.5 overflow-hidden rounded-sm border border-border bg-muted";
const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const COSTS_LINK_CLASS = `rounded-sm font-medium text-primary underline-offset-4 hover:underline ${FOCUS_RING}`;

export function BudgetBurnCard({
  agents,
  monthSpendCents,
  monthBudgetCents,
}: {
  agents: Agent[];
  monthSpendCents: number;
  monthBudgetCents: number;
}) {
  const spenders = agents
    .filter((agent) => agent.spentMonthlyCents > 0)
    .sort((a, b) => b.spentMonthlyCents - a.spentMonthlyCents)
    .slice(0, 6);
  const maxSpend = spenders[0]?.spentMonthlyCents ?? 0;
  const companyPercent = budgetUtilization(monthSpendCents, monthBudgetCents);

  return (
    <section className={CARD_CLASS} aria-label="Budget burn">
      <header className="flex items-center justify-between gap-3 border-b border-border px-3 py-2">
        <h3 className="text-xs font-semibold text-foreground">Budget burn by agent</h3>
        <div className="flex items-center gap-2.5 text-[11px]">
          <span className="text-muted-foreground">This month</span>
          <Link to="/costs?tab=budgets" className={COSTS_LINK_CLASS}>View costs</Link>
        </div>
      </header>
      {spenders.length === 0 ? (
        <div className="flex items-center justify-between gap-2 px-3 py-3 text-sm text-muted-foreground">
          <span>No agent spend recorded this month.</span>
          <Link to="/costs?tab=budgets" className={`shrink-0 text-xs ${COSTS_LINK_CLASS}`}>Budgets</Link>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {spenders.map((agent, i) => {
            const share = monthSpendCents > 0 ? Math.round((agent.spentMonthlyCents / monthSpendCents) * 100) : 0;
            const percent = budgetUtilization(agent.spentMonthlyCents, agent.budgetMonthlyCents);
            return (
              <li key={agent.id} className="px-3 py-1.5">
                <Link
                  to={agentUrl(agent)}
                  className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-sm text-xs text-inherit no-underline transition-colors hover:text-primary ${FOCUS_RING}`}
                >
                  <span className="min-w-0 truncate">{agent.name}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      <RollingNumber value={formatCents(agent.spentMonthlyCents)} />
                    </span>
                    <span className="ml-1.5 text-[11px] text-muted-foreground tabular-nums">{share}%</span>
                  </span>
                </Link>
                <div className={`mt-1 ${BAR_TRACK_CLASS}`} aria-hidden="true">
                  <div
                    className="pw-meter-fill h-full rounded-sm bg-primary transition-[width] duration-200 ease-[var(--pw-ease-out)]"
                    style={{ width: `${maxSpend > 0 ? (agent.spentMonthlyCents / maxSpend) * 100 : 0}%`, ["--pw-stagger-i" as string]: i }}
                  />
                </div>
                <p className="mt-0.5 text-[10px] text-muted-foreground tabular-nums">
                  {percent === null ? "No monthly cap" : `${percent}% of ${formatCents(agent.budgetMonthlyCents)} cap`}
                </p>
              </li>
            );
          })}
        </ul>
      )}
      <footer className="border-t border-border px-3 py-2 text-xs">
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">Total month to date</span>
          <span className="font-mono font-semibold tabular-nums text-foreground">
            <RollingNumber value={formatCents(monthSpendCents)} />
          </span>
        </div>
        {companyPercent !== null && (
          <>
            <div className={`mt-1.5 ${BAR_TRACK_CLASS}`} aria-hidden="true">
              <div
                className={`pw-meter-fill h-full rounded-sm transition-[width] duration-200 ease-[var(--pw-ease-out)] ${budgetUtilizationTone(companyPercent)}`}
                style={{ width: `${companyPercent}%`, ["--pw-stagger-i" as string]: spenders.length }}
              />
            </div>
            <p className="mt-0.5 text-[10px] text-muted-foreground tabular-nums">
              {companyPercent}% of {formatCents(monthBudgetCents)} budget
            </p>
          </>
        )}
      </footer>
    </section>
  );
}
