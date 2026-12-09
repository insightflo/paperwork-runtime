import { AlertOctagon, AlertTriangle, ArrowRight } from "lucide-react";
import { cn, formatCents } from "../../lib/utils";

export type BudgetAlertLevel = "none" | "warning" | "critical";

export interface BudgetAlertInput {
  spendCents: number;
  budgetCents: number;
  utilizationPercent: number;
  projectedMonthCents?: number;
  activeIncidentCount: number;
  pausedAgentCount?: number;
}

export interface BudgetAlertState {
  level: BudgetAlertLevel;
  reason: "incident" | "breach" | "warning" | "projected_overrun" | "none";
  title: string;
  detail: string;
  actionLabel: string;
}

export function resolveBudgetAlertState(input: BudgetAlertInput): BudgetAlertState {
  const { spendCents, budgetCents, utilizationPercent, projectedMonthCents, activeIncidentCount, pausedAgentCount = 0 } = input;
  const hasBudget = budgetCents > 0;
  const pct = Math.round(utilizationPercent);
  const isBreach = hasBudget && (utilizationPercent >= 100 || spendCents >= budgetCents);
  const isWarning = hasBudget && utilizationPercent >= 80;
  const isProjectedOverrun = hasBudget && typeof projectedMonthCents === "number" && projectedMonthCents > budgetCents;

  if (activeIncidentCount > 0) {
    const incidents = `${activeIncidentCount} open budget incident${activeIncidentCount === 1 ? "" : "s"}`;
    const paused = pausedAgentCount > 0 ? ` · ${pausedAgentCount} paused agent${pausedAgentCount === 1 ? "" : "s"}` : "";
    const spend = hasBudget ? ` · ${formatCents(spendCents)} / ${formatCents(budgetCents)} (${pct}%)` : "";
    return {
      level: "critical",
      reason: "incident",
      title: isBreach ? "Budget limit breached with active incidents" : "Open budget incident requires review",
      detail: `${incidents}${paused}${spend}`,
      actionLabel: "Review incidents",
    };
  }

  if (isBreach) {
    return {
      level: "critical",
      reason: "breach",
      title: "Monthly budget limit reached",
      detail: `${formatCents(spendCents)} spent of ${formatCents(budgetCents)} cap (${pct}%)`,
      actionLabel: "Open budgets",
    };
  }

  if (isWarning) {
    const projected = isProjectedOverrun && typeof projectedMonthCents === "number"
      ? ` · projected ~${formatCents(projectedMonthCents)} by month end`
      : "";
    return {
      level: "warning",
      reason: "warning",
      title: "Approaching monthly budget cap",
      detail: `${pct}% used (${formatCents(spendCents)} of ${formatCents(budgetCents)})${projected}`,
      actionLabel: "Manage budgets",
    };
  }

  if (isProjectedOverrun && typeof projectedMonthCents === "number") {
    return {
      level: "warning",
      reason: "projected_overrun",
      title: "Projected monthly budget overrun",
      detail: `At current pace (~${formatCents(projectedMonthCents)}), spend will exceed ${formatCents(budgetCents)} cap (${pct}% used)`,
      actionLabel: "Review budgets",
    };
  }

  return { level: "none", reason: "none", title: "", detail: "", actionLabel: "" };
}

export interface BudgetAlertBarProps extends BudgetAlertInput {
  onOpenBudgets: () => void;
  className?: string;
}

export function BudgetAlertBar({ onOpenBudgets, className, ...input }: BudgetAlertBarProps) {
  const alert = resolveBudgetAlertState(input);
  if (alert.level === "none") return null;

  const isCritical = alert.level === "critical";
  const Icon = isCritical ? AlertOctagon : AlertTriangle;

  return (
    <div
      role={isCritical ? "alert" : "status"}
      data-alert-level={alert.level}
      data-alert-reason={alert.reason}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-xs tabular-nums",
        isCritical
          ? "border-destructive/35 bg-destructive/10 text-foreground"
          : "border-[var(--pw-amber)]/35 bg-[var(--pw-amber-soft)] text-foreground",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5 sm:items-center">
        <Icon
          aria-hidden="true"
          className={cn("mt-0.5 size-4 shrink-0 sm:mt-0", isCritical ? "text-destructive" : "text-[var(--pw-amber)]")}
        />
        <div className="min-w-0">
          <p className={cn("font-semibold leading-5", isCritical ? "text-destructive" : "text-[var(--pw-amber)]")}>
            {alert.title}
          </p>
          <p className="text-muted-foreground tabular-nums">{alert.detail}</p>
        </div>
      </div>

      <button
        type="button"
        onClick={onOpenBudgets}
        className={cn(
          "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isCritical
            ? "border-destructive/40 bg-card text-destructive hover:bg-destructive/15"
            : "border-[var(--pw-amber)]/40 bg-card text-foreground hover:bg-muted",
        )}
      >
        <span>{alert.actionLabel}</span>
        <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
      </button>
    </div>
  );
}
