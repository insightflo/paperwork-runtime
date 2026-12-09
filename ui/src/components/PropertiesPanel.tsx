import { useCallback, useEffect, useState, type ReactNode } from "react";
import { PanelRightOpen } from "lucide-react";
import { usePanel } from "../context/PanelContext";
import { useCompany } from "../context/CompanyContext";
import { InspectorSidePanel } from "./InspectorSidePanel";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "./ui/sheet";

const MOBILE_BREAKPOINT_PX = 768;
const WIDE_DESKTOP_BREAKPOINT_PX = 1280;
export const INSPECTOR_TOGGLE_EVENT = "paperwork:toggle-inspector";

export interface InspectorController {
  panelContent: ReactNode;
  isExpanded: boolean;
  toggleInspector: () => void;
  setExpanded: (next: boolean) => void;
}

function getMediaQuery(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  return window.matchMedia(query);
}

function useMediaBreakpoint(query: string, fallback: () => boolean, ssrDefault = false): boolean {
  const [matches, setMatches] = useState(() => {
    const mql = getMediaQuery(query);
    if (mql) return mql.matches;
    return typeof window === "undefined" ? ssrDefault : fallback();
  });

  useEffect(() => {
    const mql = getMediaQuery(query);
    if (!mql) return;
    setMatches(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

function useIsMobileViewport(): boolean {
  return useMediaBreakpoint(
    `(max-width: ${MOBILE_BREAKPOINT_PX - 1}px)`,
    () => window.innerWidth < MOBILE_BREAKPOINT_PX,
  );
}

export function useInspectorController(): InspectorController {
  const { panelContent, panelVisible, setPanelVisible, togglePanelVisible } = usePanel();
  const [narrowOpen, setNarrowOpen] = useState(false);
  const isMobile = useIsMobileViewport();
  const isWideDesktop = useMediaBreakpoint(
    `(min-width: ${WIDE_DESKTOP_BREAKPOINT_PX}px)`,
    () => window.innerWidth >= WIDE_DESKTOP_BREAKPOINT_PX,
    true,
  );

  const usePersistentPanel = !isMobile && (isWideDesktop || Boolean(panelContent));
  const isExpanded = usePersistentPanel ? panelVisible : narrowOpen;

  const setExpanded = useCallback(
    (next: boolean) => {
      if (usePersistentPanel) setPanelVisible(next);
      else setNarrowOpen(next);
    },
    [setPanelVisible, usePersistentPanel],
  );

  const toggleInspector = useCallback(() => {
    if (usePersistentPanel) togglePanelVisible();
    else setNarrowOpen((prev) => !prev);
  }, [togglePanelVisible, usePersistentPanel]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.addEventListener(INSPECTOR_TOGGLE_EVENT, toggleInspector);
    return () => window.removeEventListener(INSPECTOR_TOGGLE_EVENT, toggleInspector);
  }, [toggleInspector]);

  return { panelContent, isExpanded, toggleInspector, setExpanded };
}

export function PropertiesPanel({ controller }: { controller: InspectorController }) {
  const { selectedCompanyId } = useCompany();
  const isMobile = useIsMobileViewport();

  if (isMobile) {
    return (
      <Sheet open={controller.isExpanded} onOpenChange={controller.setExpanded}>
        <SheetContent
          side="bottom"
          className="md:hidden h-[85dvh] max-h-[90dvh] gap-0 overflow-hidden rounded-t-xl"
          style={{ ["--pw-token-inspector-width" as string]: "100%" }}
        >
          <SheetHeader className="shrink-0 border-b border-border/80 px-4 py-3 pr-14">
            <SheetTitle className="text-sm font-semibold">인스펙터</SheetTitle>
            <SheetDescription className="sr-only">
              속성, 실시간 작업, 서브에이전트 및 대기 큐 인스펙터
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-hidden">
            {controller.isExpanded ? (
              <InspectorSidePanel
                companyId={selectedCompanyId}
                panelContent={controller.panelContent}
              />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  if (!controller.isExpanded) {
    return (
      <aside
        className="hidden md:flex w-11 shrink-0 border-l border-border/80 bg-background/95 flex-col items-center tabular-nums shadow-[inset_1px_0_0_rgba(255,255,255,0.65)] dark:border-white/[0.065] dark:bg-card/95 dark:shadow-[inset_1px_0_0_rgba(255,255,255,0.055)]"
      >
        <button
          type="button"
          className="flex h-full w-11 cursor-pointer flex-col items-center gap-2.5 px-1.5 py-3 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset dark:hover:bg-card"
          onClick={() => controller.setExpanded(true)}
          aria-label="인스펙터 열기"
          title="인스펙터 열기"
        >
          <span
            className="tactile-card flex size-7 items-center justify-center rounded-[10px] border border-border/70 bg-background/80 text-primary shadow-[inset_0_1px_0_rgba(255,255,255,0.75)] dark:border-primary/25 dark:bg-card dark:text-primary dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]"
          >
            <PanelRightOpen className="size-4 shrink-0" aria-hidden="true" />
          </span>
          <span className="text-[10px] font-mono font-semibold uppercase tracking-[0.22em] text-muted-foreground [writing-mode:vertical-rl]">
            Inspector
          </span>
        </button>
      </aside>
    );
  }

  return (
    <aside
      className="hidden md:flex shrink-0 flex-col overflow-hidden tabular-nums border-l border-border/80 bg-background/95 text-foreground shadow-[-12px_0_32px_rgba(15,23,42,0.05)] transition-[width,opacity] duration-200 ease-in-out dark:border-white/[0.065] dark:bg-card dark:shadow-[-18px_0_44px_rgba(0,0,0,0.34)]"
      style={{ width: "var(--pw-token-inspector-width)" }}
    >
      <InspectorSidePanel
        companyId={selectedCompanyId}
        panelContent={controller.panelContent}
        onClose={() => controller.setExpanded(false)}
      />
    </aside>
  );
}
