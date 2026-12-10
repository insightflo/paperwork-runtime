import { Suspense, lazy, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, Moon, Settings, Sun } from "lucide-react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { AppVersionBadge } from "./AppVersionBadge";
import { useDialog } from "../context/DialogContext";
import { accessApi } from "../api/access";
import { healthApi } from "../api/health";
import { heartbeatsApi } from "../api/heartbeats";
import { queryKeys } from "../lib/queryKeys";
import { useAfterInitialPaint } from "../hooks/useAfterInitialPaint";
import { normalizeRememberedInstanceSettingsPath } from "../lib/instance-settings";
import { readPaperworkStorageItem } from "../lib/storage-keys";
import { cn } from "../lib/utils";
import { ACCESS_ME_QUERY_KEY } from "./access-settings/AccessRouteGuards";

export const INSTANCE_SETTINGS_MEMORY_KEY = "paperwork.lastInstanceSettingsPath";
export const OPEN_SHORTCUTS_EVENT = "paperwork:open-shortcuts";
export const TOGGLE_SIDEBAR_EVENT = "paperwork:toggle-sidebar";

export const WORKSPACE_SHORTCUT_PATHS = [
  "/dashboard",
  "/missions",
  "/issues",
  "/inbox",
  "/human-operator",
] as const;

export function useOpenShortcutsEvent(onOpen: () => void) {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOpen = () => onOpen();
    window.addEventListener(OPEN_SHORTCUTS_EVENT, handleOpen);
    return () => window.removeEventListener(OPEN_SHORTCUTS_EVENT, handleOpen);
  }, [onOpen]);
}

export function useToggleSidebarEvent(handler: () => void) {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleToggle = () => handler();
    window.addEventListener(TOGGLE_SIDEBAR_EVENT, handleToggle);
    return () => window.removeEventListener(TOGGLE_SIDEBAR_EVENT, handleToggle);
  }, [handler]);
}

const LazyNewIssueDialog = lazy(async () => ({ default: (await import("./NewIssueDialog")).NewIssueDialog }));
const LazyNewProjectDialog = lazy(async () => ({ default: (await import("./NewProjectDialog")).NewProjectDialog }));
const LazyNewMissionDialog = lazy(async () => ({ default: (await import("./NewMissionDialog")).NewMissionDialog }));
const LazyNewAgentDialog = lazy(async () => ({ default: (await import("./NewAgentDialog")).NewAgentDialog }));

export function DialogMounts() {
  const { newIssueOpen, newProjectOpen, newMissionOpen, newAgentOpen } = useDialog();
  if (!newIssueOpen && !newProjectOpen && !newMissionOpen && !newAgentOpen) return null;
  return (
    <Suspense fallback={null}>
      {newIssueOpen && <LazyNewIssueDialog />}
      {newProjectOpen && <LazyNewProjectDialog />}
      {newMissionOpen && <LazyNewMissionDialog />}
      {newAgentOpen && <LazyNewAgentDialog />}
    </Suspense>
  );
}

export function readRememberedInstanceSettingsPath(): string {
  return normalizeRememberedInstanceSettingsPath(readPaperworkStorageItem(INSTANCE_SETTINGS_MEMORY_KEY));
}

export function useAutoCompactSidebar(isMobile: boolean, setSidebarOpen: (open: boolean) => void) {
  const prevBelowThreshold = useRef<boolean | null>(null);
  useEffect(() => {
    if (isMobile || typeof window === "undefined") return;
    const onResize = () => {
      const below = window.innerWidth < 1100;
      if (prevBelowThreshold.current === null) {
        prevBelowThreshold.current = below;
        if (below) setSidebarOpen(false);
        return;
      }
      if (below !== prevBelowThreshold.current) {
        prevBelowThreshold.current = below;
        setSidebarOpen(!below);
      }
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isMobile, setSidebarOpen]);
}

function useHasQueryClient(): boolean {
  if (typeof useQueryClient !== "function") return true;
  try { useQueryClient(); return true; } catch { return false; }
}

function InstanceSettingsFooterLink({ target, onCloseMobile }: { target: string; onCloseMobile?: () => void }) {
  const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => healthApi.get(), retry: false });
  const isLocalTrusted = healthQuery.data?.deploymentMode === "local_trusted";
  const meQuery = useQuery({
    queryKey: ACCESS_ME_QUERY_KEY,
    queryFn: () => accessApi.getMe(),
    enabled: !healthQuery.isLoading && !isLocalTrusted,
    retry: false,
  });
  if (!isLocalTrusted && meQuery.data?.isInstanceAdmin !== true) return null;
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className="h-6 w-6 shrink-0 rounded-md border border-transparent text-muted-foreground hover:border-border/80 hover:bg-accent/60 hover:text-foreground dark:hover:border-white/[0.08] dark:hover:bg-white/[0.05]"
      asChild
    >
      <Link to={target} aria-label="Instance settings" title="Instance settings" onClick={onCloseMobile}>
        <Settings className="h-3.5 w-3.5" aria-hidden="true" />
      </Link>
    </Button>
  );
}

export function SidebarFooterBar(props: {
  healthVersion?: string;
  instanceSettingsTarget: string;
  theme: "light" | "dark";
  nextTheme: string;
  onToggleTheme: () => void;
  onOpenShortcuts?: () => void;
  onCloseMobile?: () => void;
  withBackground?: boolean;
}) {
  const hasQueryClient = useHasQueryClient();
  return (
    <div
      className={cn(
        "border-t border-r border-sidebar-border bg-sidebar px-2.5 py-1.5",
        props.withBackground && "backdrop-blur-sm",
      )}
    >
      <div className="flex items-center justify-between gap-1.5 font-mono text-[10.5px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 text-[10px] font-medium text-[var(--pw-lime)]" title="운영 중">
            <span className="pw-live-dot" />
            <span className="truncate">정상</span>
          </span>
          <AppVersionBadge version={props.healthVersion} />
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {props.onOpenShortcuts && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-6 shrink-0 rounded-md border border-transparent text-muted-foreground hover:border-border/80 hover:bg-accent/60 hover:text-foreground dark:hover:border-white/[0.08] dark:hover:bg-white/[0.05]"
              onClick={() => {
                props.onCloseMobile?.();
                props.onOpenShortcuts?.();
              }}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts (?)"
            >
              <span aria-hidden="true" className="font-mono text-xs font-medium leading-none">?</span>
            </Button>
          )}
          {hasQueryClient && (
            <InstanceSettingsFooterLink target={props.instanceSettingsTarget} onCloseMobile={props.onCloseMobile} />
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="h-6 w-6 shrink-0 rounded-md border border-transparent text-muted-foreground hover:border-border/80 hover:bg-accent/60 hover:text-foreground dark:hover:border-white/[0.08] dark:hover:bg-white/[0.05]"
            onClick={props.onToggleTheme}
            aria-label={`Switch to ${props.nextTheme} mode`}
            title={`Switch to ${props.nextTheme} mode`}
          >
            {props.theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function StickyLiveRunDock(props: { companyId: string | null; companyPrefix?: string }) {
  const ready = useAfterInitialPaint(900);
  const { data: liveRuns } = useQuery({
    queryKey: props.companyId ? queryKeys.liveRuns(props.companyId) : ["live-runs", "none"],
    queryFn: () => heartbeatsApi.liveRunsForCompany(props.companyId!),
    enabled: Boolean(props.companyId) && ready,
    refetchInterval: 10_000,
  });
  const active = liveRuns ?? [];
  if (active.length === 0) return null;

  const first = active[0]!;
  const targetUrl = props.companyPrefix
    ? `/${props.companyPrefix}/agents/${first.agentId}/runs/${first.id}`
    : `/agents/${first.agentId}/runs/${first.id}`;

  return (
    <div
      data-provider={first.adapterType}
      className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] right-4 z-40 hidden md:bottom-[max(0.75rem,env(safe-area-inset-bottom))] md:right-16 md:flex items-center gap-2.5 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 text-xs text-card-foreground shadow-lg backdrop-blur-md"
    >
      <span
        aria-hidden="true"
        className="size-2 rounded-full animate-pulse shrink-0"
        style={{ backgroundColor: "var(--pw-token-provider-current)" }}
      />
      <Activity aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
      <span className="font-medium truncate max-w-[180px] tabular-nums">
        {active.length === 1 ? first.agentName : `${active.length} active runs`}
      </span>
      <Link
        to={targetUrl}
        className="rounded-sm border border-border/80 bg-background/70 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide text-primary transition-colors hover:border-primary/40 hover:text-foreground"
      >
        Inspect
      </Link>
    </div>
  );
}
