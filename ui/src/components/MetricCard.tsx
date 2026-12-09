import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { RollingNumber } from "./RollingNumber";

interface MetricCardProps {
  icon: LucideIcon;
  value: string | number;
  label: string;
  description?: ReactNode;
  to?: string;
  onClick?: () => void;
}

export function MetricCard({ icon: Icon, value, label, description, to, onClick }: MetricCardProps) {
  const isClickable = !!(to || onClick);

  const inner = (
    <div
      className={cn(
        "tactile-card group relative h-full overflow-hidden rounded-xl border border-border/80 bg-card/80 px-4 py-3.5 sm:px-5 sm:py-4 tabular-nums transition-[border-color,background-color,box-shadow] duration-150",
        isClickable && "cursor-pointer hover:border-primary/40 hover:bg-accent/40",
      )}
    >
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-foreground/10 to-transparent" />
      <div aria-hidden className="pointer-events-none absolute left-0 top-3 h-[calc(100%-1.5rem)] w-px bg-gradient-to-b from-primary/50 via-primary/15 to-transparent" />
      <div className="relative flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <p className="font-mono text-2xl sm:text-3xl font-semibold tracking-tight tabular-nums text-foreground">
            <RollingNumber value={value} />
          </p>
          <p className="mt-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
            {label}
          </p>
          {description && (
            <div className="text-xs text-muted-foreground/80 mt-1.5 hidden sm:block">{description}</div>
          )}
        </div>
        <div className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background/70 text-primary">
          <Icon className="h-4 w-4" aria-hidden="true" />
        </div>
      </div>
    </div>
  );

  if (to) {
    return (
      <Link
        to={to}
        className="block h-full rounded-xl no-underline text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClick}
      >
        {inner}
      </Link>
    );
  }

  if (onClick) {
    return (
      <button
        type="button"
        className="block h-full w-full rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }

  return inner;
}
