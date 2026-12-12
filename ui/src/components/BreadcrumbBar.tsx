import { Link } from "@/lib/router";
import {
  Bot, FolderKanban, Menu, PanelLeftClose, PanelLeftOpen, Plus, Rocket, Search, SquarePen,
} from "lucide-react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useOptionalDialog } from "../context/DialogContext";
import { useLiveConnectionState, type LiveConnectionState } from "../context/LiveConnectionContext";
import { useSidebar } from "../context/SidebarContext";
import { cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Fragment, type ReactNode } from "react";

// 48px Combo 1 Tactile Cockpit command header: mobile flex [toggle + crumbs | actions], md+ 3-col with centered ⌘K search.
const headerClassName =
  "h-12 shrink-0 flex items-center justify-between gap-2 md:grid md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:gap-3 border-b border-border bg-card/90 text-foreground shadow-xs backdrop-blur-sm px-2 sm:px-3 md:px-4";

const crumbSeparatorClassName = "text-muted-foreground/60 [&>svg]:size-3 [&>svg]:stroke-[1.75]";

const LIVE_STATUS_META: Record<LiveConnectionState, { label: string; title: string; chipClass: string; dotClass: string }> = {
  connected: {
    label: "LIVE", title: "Live updates connected",
    chipClass: "border-emerald-700/25 bg-emerald-700/10 text-emerald-700 dark:border-emerald-300/25 dark:bg-emerald-300/10 dark:text-emerald-300",
    dotClass: "pw-live-dot bg-emerald-700 shadow-none dark:bg-emerald-300",
  },
  reconnecting: {
    label: "RECONNECTING", title: "Reconnecting to live updates",
    chipClass: "border-amber-600/30 bg-amber-500/10 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300",
    dotClass: "size-1.5 shrink-0 rounded-full bg-amber-600 animate-pulse motion-reduce:animate-none dark:bg-amber-400",
  },
  offline: {
    label: "OFFLINE", title: "Live updates offline",
    chipClass: "border-destructive/30 bg-destructive/10 text-destructive",
    dotClass: "size-1.5 shrink-0 rounded-full bg-destructive",
  },
};

/** Opens the real CommandPalette by replaying its existing keyboard shortcut on document. */
function openCommandPalette() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
}

export function BreadcrumbBar() {
  const { breadcrumbs } = useBreadcrumbs();
  const { selectedCompany, canWrite } = useCompany();
  const dialog = useOptionalDialog();
  const { sidebarOpen, toggleSidebar, isMobile } = useSidebar();
  const connectionState = useLiveConnectionState();
  const liveStatus = LIVE_STATUS_META[connectionState];
  const companyPrefix = selectedCompany?.issuePrefix?.trim() || null;
  const showQuickCreate = Boolean(dialog) && canWrite !== false;

  const menuButton = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className="-ml-1 min-h-11 min-w-11 shrink-0 text-muted-foreground hover:bg-accent hover:text-[var(--pw-cobalt)] sm:min-h-8 sm:min-w-8 sm:size-8"
      onClick={toggleSidebar}
      aria-label={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
      title="Toggle sidebar ([)"
      aria-expanded={sidebarOpen}
    >
      {isMobile ? (
        <Menu className="size-5" aria-hidden="true" />
      ) : sidebarOpen ? (
        <PanelLeftClose className="size-4" aria-hidden="true" />
      ) : (
        <PanelLeftOpen className="size-4" aria-hidden="true" />
      )}
    </Button>
  );

  const searchButton = (
    <Button
      type="button"
      variant="ghost"
      onClick={openCommandPalette}
      aria-label="Open command palette"
      aria-keyshortcuts="Meta+K"
      title="Search missions, agents, approvals… (⌘K)"
      className="hidden h-[30px] w-[clamp(220px,32vw,420px)] justify-start gap-2 rounded-lg border border-border bg-muted/70 px-2.5 text-xs font-normal text-muted-foreground shadow-xs transition-colors hover:border-ring/40 hover:bg-card hover:text-foreground md:flex"
    >
      <Search className="size-3.5 shrink-0 text-[var(--pw-cobalt)]" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">Search missions, agents, approvals…</span>
      <kbd
        aria-hidden="true"
        className="ml-auto shrink-0 rounded border border-border bg-card px-1.5 py-px font-mono text-[10px] leading-[1.4] text-muted-foreground tabular-nums shadow-xs"
      >
        ⌘K
      </kbd>
    </Button>
  );

  let crumbs: ReactNode = <div className="min-w-0 flex-1" />;
  if (breadcrumbs.length === 1) {
    crumbs = (
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
        {companyPrefix && (
          <>
            <span className="shrink-0 font-mono text-xs font-medium text-muted-foreground">{companyPrefix}</span>
            <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/50">/</span>
          </>
        )}
        <h1 className="truncate text-sm font-semibold uppercase tracking-wider text-foreground tabular-nums">{breadcrumbs[0].label}</h1>
      </div>
    );
  } else if (breadcrumbs.length > 1) {
    crumbs = (
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
        {companyPrefix && (
          <>
            <span className="shrink-0 font-mono text-xs font-medium text-muted-foreground">{companyPrefix}</span>
            <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/50">/</span>
          </>
        )}
        <Breadcrumb className="min-w-0 overflow-hidden">
          <BreadcrumbList className="flex-nowrap gap-1.5 uppercase tracking-wider tabular-nums">
            {breadcrumbs.map((crumb, i) => {
              const isLast = i === breadcrumbs.length - 1;
              return (
                <Fragment key={i}>
                  {i > 0 && <BreadcrumbSeparator className={crumbSeparatorClassName} />}
                  <BreadcrumbItem className={isLast ? "min-w-0" : "shrink-0"}>
                    {isLast || !crumb.href ? (
                      <BreadcrumbPage className="truncate font-semibold text-foreground">{crumb.label}</BreadcrumbPage>
                    ) : (
                      <BreadcrumbLink asChild className="text-muted-foreground hover:text-[var(--pw-cobalt)]">
                        <Link to={crumb.href}>{crumb.label}</Link>
                      </BreadcrumbLink>
                    )}
                  </BreadcrumbItem>
                </Fragment>
              );
            })}
          </BreadcrumbList>
        </Breadcrumb>
      </div>
    );
  }

  return (
    <div className={headerClassName}>
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
        {menuButton}
        {crumbs}
        {breadcrumbs.length > 0 && (
          <span
            role="status"
            aria-label="Live telemetry status"
            title={liveStatus.title}
            data-connection-state={connectionState}
            className={cn(
              "hidden shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium lg:inline-flex",
              liveStatus.chipClass,
            )}
          >
            <span aria-hidden="true" className={liveStatus.dotClass} />
            {liveStatus.label}
          </span>
        )}
      </div>
      {searchButton}
      <div className="flex shrink-0 items-center justify-end gap-1 sm:gap-1.5 md:min-w-0">
        {showQuickCreate && dialog && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="icon-sm"
                aria-label="Quick create"
                title="Quick create"
                className="min-h-11 min-w-11 shrink-0 rounded-lg border border-primary/25 bg-primary text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 sm:min-h-8 sm:min-w-8 sm:size-8 md:size-7"
              >
                <Plus className="size-3.5" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={6}
              className="w-52 rounded-xl border-border bg-popover/95 p-1.5 text-popover-foreground shadow-lg backdrop-blur-md"
            >
              <DropdownMenuLabel className="px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                Quick create
              </DropdownMenuLabel>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                className="min-h-10 cursor-pointer rounded-md text-xs sm:min-h-0"
                onSelect={() => dialog.openNewMission()}
              >
                <Rocket className="size-3.5 text-[var(--pw-cobalt)]" aria-hidden="true" />
                New Mission
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-10 cursor-pointer rounded-md text-xs sm:min-h-0"
                onSelect={() => dialog.openNewIssue()}
              >
                <SquarePen className="size-3.5 text-emerald-700 dark:text-emerald-300" aria-hidden="true" />
                New Work Item
                <kbd aria-hidden="true" className="ml-auto rounded border border-border bg-muted px-1 py-px font-mono text-[10px] text-muted-foreground">
                  C
                </kbd>
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-10 cursor-pointer rounded-md text-xs sm:min-h-0"
                onSelect={() => dialog.openNewAgent()}
              >
                <Bot className="size-3.5 text-[var(--pw-token-warning)]" aria-hidden="true" />
                New Agent
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-10 cursor-pointer rounded-md text-xs sm:min-h-0"
                onSelect={() => dialog.openNewProject()}
              >
                <FolderKanban className="size-3.5 text-muted-foreground" aria-hidden="true" />
                New Work Context
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={openCommandPalette}
          aria-label="Search"
          title="Search (⌘K)"
          className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground sm:min-h-8 sm:min-w-8 sm:size-8 md:hidden"
        >
          <Search className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
