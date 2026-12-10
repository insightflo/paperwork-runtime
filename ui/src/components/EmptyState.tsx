import { Plus } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import { Button } from "@/components/ui/button";

export interface EmptyStateProps {
  icon: LucideIcon;
  message: string;
  description?: string;
  action?: string;
  actionIcon?: LucideIcon;
  onAction?: () => void;
  secondaryAction?: string;
  onSecondaryAction?: () => void;
  secondaryHref?: string;
}

export function EmptyState({
  icon: Icon,
  message,
  description,
  action,
  actionIcon: ActionIcon = Plus,
  onAction,
  secondaryAction,
  onSecondaryAction,
  secondaryHref,
}: EmptyStateProps) {
  const inRouter = useInRouterContext();
  const hasPrimary = Boolean(action && onAction);
  const hasSecondary = Boolean(secondaryAction && (onSecondaryAction || secondaryHref));

  return (
    <div className="tactile-card relative flex flex-col items-center justify-center overflow-hidden rounded-xl border border-dashed border-border bg-card/70 px-6 py-10 text-center text-card-foreground shadow-xs tabular-nums">
      <div className="mb-3.5 flex size-11 items-center justify-center rounded-lg border border-border bg-muted/60 text-muted-foreground">
        <Icon aria-hidden="true" className="size-5 text-[var(--pw-token-accent)]" />
      </div>
      <p className="max-w-md text-sm font-semibold leading-6 text-balance text-foreground">{message}</p>
      {description && (
        <p className="mt-1.5 max-w-md text-xs leading-5 text-pretty text-muted-foreground">{description}</p>
      )}
      {(hasPrimary || hasSecondary) && (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {hasPrimary && (
            <Button
              type="button"
              size="sm"
              onClick={onAction}
              className="bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ActionIcon aria-hidden="true" className="mr-1.5 size-4" />
              {action}
            </Button>
          )}
          {secondaryAction && onSecondaryAction && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onSecondaryAction}
              className="border-border bg-card text-foreground hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {secondaryAction}
            </Button>
          )}
          {secondaryAction && !onSecondaryAction && secondaryHref && (
            <Button
              asChild
              variant="outline"
              size="sm"
              className="border-border bg-card text-foreground hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {inRouter ? <Link to={secondaryHref}>{secondaryAction}</Link> : <a href={secondaryHref}>{secondaryAction}</a>}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
