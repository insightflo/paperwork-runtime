import { useEffect } from "react";
import type { ReactNode } from "react";
import { Download, Layers, X } from "lucide-react";

export interface FleetConcurrencyDrawerProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  headline?: string;
  csvExportUrl?: string | null;
  children?: ReactNode;
}

const DEFAULT_TITLE = "동시 실행 및 큐 현황";

export function buildQueueTelemetryCsvUrl(companyId: string): string {
  return `/api/companies/${encodeURIComponent(companyId)}/queue-telemetry/export.csv`;
}

export function FleetConcurrencyDrawer({
  open,
  onClose,
  title,
  headline,
  csvExportUrl,
  children,
}: FleetConcurrencyDrawerProps) {
  const drawerTitle = title ?? DEFAULT_TITLE;

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, open]);

  if (!open) return null;

  return (
    <div
      data-fleet-concurrency-drawer-backdrop
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/40 backdrop-blur-sm md:items-stretch md:justify-end"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={drawerTitle}
        data-testid="fleet-concurrency-drawer"
        className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border-t border-border bg-card pb-[env(safe-area-inset-bottom)] text-card-foreground shadow-2xl md:h-dvh md:max-h-none md:max-w-xl md:rounded-none md:border-t-0 md:border-l"
      >
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-border md:hidden" aria-hidden="true" />
        <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5 md:px-5 md:py-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-secondary text-secondary-foreground">
              <Layers className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 className="truncate text-balance text-sm font-semibold">{drawerTitle}</h2>
              {headline ? <p className="mt-1 text-pretty text-sm leading-5 text-muted-foreground">{headline}</p> : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {csvExportUrl ? (
              <a
                href={csvExportUrl}
                download="queue-telemetry.csv"
                className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border bg-secondary px-3 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9 md:px-2.5"
              >
                <Download className="size-3.5" aria-hidden="true" />
                CSV
              </a>
            ) : null}
            <button
              type="button"
              aria-label="닫기"
              onClick={onClose}
              className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:px-5">{children}</div>
      </aside>
    </div>
  );
}
