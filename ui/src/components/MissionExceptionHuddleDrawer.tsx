import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import { FileText, History, ShieldAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";

export interface MissionExceptionHuddleDrawerProps {
  open: boolean;
  missionTitle?: string;
  onClose: () => void;
  telemetrySlot?: ReactNode;
  timeoutBannerSlot?: ReactNode;
  historySlot?: ReactNode;
  auditSlot?: ReactNode;
  initialTab?: "history" | "audit";
  className?: string;
}

type HuddleDrawerTab = NonNullable<MissionExceptionHuddleDrawerProps["initialTab"]>;

export function MissionExceptionHuddleDrawer({
  open,
  missionTitle,
  onClose,
  telemetrySlot,
  timeoutBannerSlot,
  historySlot,
  auditSlot,
  initialTab = "history",
  className,
}: MissionExceptionHuddleDrawerProps) {
  const idBase = useId();
  const [activeTab, setActiveTab] = useState<HuddleDrawerTab>(initialTab);
  const titleId = `${idBase}-title`;
  const historyPanelId = `${idBase}-history-panel`;
  const auditPanelId = `${idBase}-audit-panel`;
  const historyTabId = `${idBase}-history-tab`;
  const auditTabId = `${idBase}-audit-tab`;
  const title = missionTitle?.trim() || "예외 허들 / Exception Huddles";

  useEffect(() => {
    if (!open) return;
    setActiveTab(initialTab);
  }, [initialTab, open]);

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
      data-mission-exception-huddle-drawer-backdrop
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/45 backdrop-blur-[2px] md:items-stretch md:justify-end"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn(
          "tactile-card flex max-h-[85dvh] w-full flex-col rounded-t-2xl rounded-b-none border-t border-border bg-card pb-[env(safe-area-inset-bottom)] text-card-foreground shadow-2xl md:h-dvh md:max-h-none md:max-w-md md:rounded-none md:border-t-0 md:border-l",
          className,
        )}
      >
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-border md:hidden" aria-hidden="true" />
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlert className="size-4 shrink-0 text-[var(--pw-token-warning)]" aria-hidden="true" />
            <h2 id={titleId} className="truncate text-balance text-sm font-semibold text-foreground">
              {title}
            </h2>
          </div>
          <button
            type="button"
            aria-label="닫기"
            onClick={onClose}
            className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
          {timeoutBannerSlot != null ? <div className="shrink-0">{timeoutBannerSlot}</div> : null}
          {telemetrySlot != null ? <div className="shrink-0">{telemetrySlot}</div> : null}

          <div
            role="tablist"
            aria-label="예외 허들 기록 탭"
            className="tactile-card inline-flex w-fit shrink-0 items-center gap-1 rounded-[10px] border border-border bg-muted/80 p-1"
          >
            <button
              type="button"
              role="tab"
              id={historyTabId}
              aria-selected={activeTab === "history"}
              aria-controls={historyPanelId}
              onClick={() => setActiveTab("history")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeTab === "history"
                  ? "bg-card text-foreground shadow-sm ring-1 ring-[var(--pw-token-success)]/45"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <History className="size-3.5" aria-hidden="true" />
              <span>이력 / History</span>
            </button>
            <button
              type="button"
              role="tab"
              id={auditTabId}
              aria-selected={activeTab === "audit"}
              aria-controls={auditPanelId}
              onClick={() => setActiveTab("audit")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                activeTab === "audit"
                  ? "bg-card text-foreground shadow-sm ring-1 ring-[var(--pw-token-accent)]/45"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <FileText className="size-3.5" aria-hidden="true" />
              <span>감사 기록 / Audit</span>
            </button>
          </div>

          {activeTab === "history" ? (
            <div
              id={historyPanelId}
              role="tabpanel"
              aria-labelledby={historyTabId}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            >
              {historySlot}
            </div>
          ) : (
            <div
              id={auditPanelId}
              role="tabpanel"
              aria-labelledby={auditTabId}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
            >
              {auditSlot}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
