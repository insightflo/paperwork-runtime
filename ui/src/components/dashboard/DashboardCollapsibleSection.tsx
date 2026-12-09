import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../../lib/utils";

export interface DashboardCollapsibleSectionProps {
  id: string;
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  collapsed: boolean;
  onToggle: () => void;
  collapsedSummary?: ReactNode;
  headerExtra?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function DashboardCollapsibleSection({
  id,
  title,
  subtitle,
  icon,
  collapsed,
  onToggle,
  collapsedSummary,
  headerExtra,
  children,
  className,
}: DashboardCollapsibleSectionProps) {
  const headingId = `dashboard-section-heading-${id}`;
  const panelId = `dashboard-section-panel-${id}`;

  return (
    <section
      aria-labelledby={headingId}
      data-dashboard-section={id}
      data-collapsed={collapsed ? "true" : "false"}
      className={cn("space-y-2.5", className)}
    >
      <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-xs">
        <h2 id={headingId} className="m-0 min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={!collapsed}
            aria-controls={panelId}
            data-testid={`dashboard-section-toggle-${id}`}
            onClick={onToggle}
            className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-1.5 py-1 text-left text-foreground transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
          >
            <span className="flex min-w-0 items-center gap-2">
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform duration-150 ease-out motion-reduce:transition-none",
                  collapsed && "-rotate-90",
                )}
              />
              {icon && (
                <span aria-hidden="true" className="shrink-0 text-primary">
                  {icon}
                </span>
              )}
              <span className="truncate text-xs font-semibold text-foreground text-balance">
                {title}
              </span>
              {subtitle && (
                <span className="hidden truncate text-[11px] font-normal text-muted-foreground sm:inline">
                  {subtitle}
                </span>
              )}
            </span>

            <span className="flex shrink-0 items-center gap-2">
              {collapsed && collapsedSummary && (
                <span
                  data-testid={`dashboard-section-summary-${id}`}
                  className="inline-flex max-w-[260px] items-center gap-1.5 truncate rounded-full border border-border bg-secondary px-2.5 py-0.5 text-[11px] font-medium text-foreground tabular-nums sm:max-w-none"
                >
                  {collapsedSummary}
                </span>
              )}
              <span className="text-[11px] font-medium text-muted-foreground">
                {collapsed ? "펼치기" : "접기"}
              </span>
            </span>
          </button>
        </h2>

        {headerExtra && <div className="shrink-0">{headerExtra}</div>}
      </div>

      <div id={panelId} role="region" aria-labelledby={headingId} hidden={collapsed}>
        {!collapsed ? children : null}
      </div>
    </section>
  );
}
