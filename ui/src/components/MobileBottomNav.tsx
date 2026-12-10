import { useMemo } from "react";
import { NavLink, useLocation } from "@/lib/router";
import {
  Rocket,
  CircleDot,
  SquarePen,
  Users,
  Inbox,
} from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { cn } from "../lib/utils";
import { useInboxBadge } from "../hooks/useInboxBadge";

interface MobileBottomNavProps {
  visible: boolean;
}

interface MobileNavLinkItem {
  type: "link";
  to: string;
  label: string;
  icon: typeof Rocket;
  badge?: number;
}

interface MobileNavActionItem {
  type: "action";
  label: string;
  icon: typeof SquarePen;
  onClick: () => void;
}

type MobileNavItem = MobileNavLinkItem | MobileNavActionItem;

const NAV_ITEM_CLASS =
  "relative flex min-h-[44px] min-w-[44px] flex-col items-center justify-center gap-1 rounded-md px-1 py-1.5 text-[10px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

export function MobileBottomNav({ visible }: MobileBottomNavProps) {
  const location = useLocation();
  const { selectedCompanyId, canWrite } = useCompany();
  const { openNewIssue } = useDialog();
  const inboxBadge = useInboxBadge(selectedCompanyId);
  const canCreate = canWrite === true;

  const items = useMemo<MobileNavItem[]>(() => {
    const base: MobileNavItem[] = [
      { type: "link", to: "/missions", label: "Missions", icon: Rocket },
      { type: "link", to: "/issues", label: "Work", icon: CircleDot },
    ];
    if (canCreate) {
      base.push({ type: "action", label: "Create", icon: SquarePen, onClick: () => openNewIssue() });
    }
    base.push(
      { type: "link", to: "/agents/all", label: "Agents", icon: Users },
      {
        type: "link",
        to: "/inbox",
        label: "Inbox",
        icon: Inbox,
        badge: inboxBadge.inbox,
      },
    );
    return base;
  }, [canCreate, openNewIssue, inboxBadge.inbox]);

  return (
    <nav
      className={cn(
        "fixed bottom-0 left-0 right-0 z-30 border-t border-border/80 bg-sidebar/95 backdrop-blur-md transition-transform duration-200 ease-out motion-reduce:transition-none md:hidden pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]",
        visible ? "translate-y-0" : "translate-y-full pointer-events-none",
      )}
      aria-label="Mobile navigation"
      inert={!visible || undefined}
    >
      <div className={cn("grid min-h-16 items-stretch gap-0.5 px-1 py-1", canCreate ? "grid-cols-5" : "grid-cols-4")}>
        {items.map((item) => {
          if (item.type === "action") {
            const Icon = item.icon;
            const active = /\/issues\/new(?:\/|$)/.test(location.pathname);
            return (
              <button
                key={item.label}
                type="button"
                onClick={item.onClick}
                className={cn(
                  NAV_ITEM_CLASS,
                  active
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Icon className="size-[18px] shrink-0" aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          }

          const Icon = item.icon;
          return (
            <NavLink
              key={item.label}
              to={item.to}
              className={({ isActive }) =>
                cn(
                  NAV_ITEM_CLASS,
                  isActive
                    ? "text-primary"
                    : "text-muted-foreground hover:text-foreground",
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span className="relative">
                    <Icon
                      className={cn("size-[18px] shrink-0", isActive && "stroke-[2.3]")}
                      aria-hidden="true"
                    />
                    {item.badge != null && item.badge > 0 && (
                      <span className="absolute -right-2 -top-2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-primary-foreground">
                        {item.badge > 99 ? "99+" : item.badge}
                      </span>
                    )}
                  </span>
                  <span className="truncate">{item.label}</span>
                </>
              )}
            </NavLink>
          );
        })}
      </div>
    </nav>
  );
}
