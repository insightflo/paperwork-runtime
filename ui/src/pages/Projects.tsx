import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PROJECT_STATUSES, type ProjectStatus } from "@paperwork/shared";
import { projectsApi } from "../api/projects";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { queryKeys } from "../lib/queryKeys";
import { StatusBadge } from "../components/StatusBadge";
import { EmptyState } from "../components/EmptyState";
import { EMPTY_STATE_PRESETS } from "../components/onboarding/empty-state-presets";
import { PageSkeleton } from "../components/PageSkeleton";
import { Link } from "@/lib/router";
import { formatDate, projectUrl, cn } from "../lib/utils";
import { Button } from "@/components/ui/button";
import { useListSearchShortcut } from "../hooks/useListSearchShortcut";
import { Hexagon, Plus, Search, X } from "lucide-react";

type StatusTab = "all" | ProjectStatus;

const STATUS_TABS: { value: StatusTab; label: string }[] = [
  { value: "all", label: "All" },
  ...PROJECT_STATUSES
    .filter((status) => status !== "cancelled")
    .map((status) => ({ value: status, label: status.replace("_", " ") })),
];

// Warm-paper semantic cockpit tokens from paperwork-tokens.css and index.css.
const CONTROL =
  "h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none transition-colors focus:border-[var(--pw-token-accent)] placeholder:text-muted-foreground";
const SEGMENT_ACTIVE = "bg-card text-foreground shadow-[inset_0_0_0_1px_var(--pw-token-border-strong)]";
const SEGMENT_IDLE = "text-muted-foreground hover:text-foreground";
/** Explicit column tracks: color + name/description (flexes, truncates) | target | updated | status pill (never wraps). */
const ROW_TRACKS =
  "grid grid-cols-[minmax(0,1fr)_max-content] items-center gap-x-3 sm:grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_max-content]";
const LIST_FRAME = "tactile-card divide-y divide-border/75 border-border bg-card";

interface StripCellProps {
  label: string;
  value: number;
  active: boolean;
  dot: string;
  title: string;
  onClick: () => void;
}

/** One cell of the 1-row cockpit strip: micro status dot · label · bold tabular count. Doubles as a filter shortcut. */
function StripCell({ label, value, active, dot, title, onClick }: StripCellProps) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title}
      onClick={onClick}
      className={cn(
        "cockpit-cell min-w-0 flex-1 justify-center py-2 transition-colors sm:py-0",
        active ? "bg-accent text-foreground shadow-[inset_0_-2px_0_var(--pw-token-success)]" : "hover:bg-accent/50 hover:text-foreground",
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot)} />
      <span className="truncate uppercase tracking-wide">{label}</span>
      <b className="ml-1">{value}</b>
    </button>
  );
}

export function Projects() {
  const { selectedCompanyId, canWrite = true } = useCompany();
  const { openNewProject } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { isMobile } = useSidebar();
  const [tab, setTab] = useState<StatusTab>("all");
  const [pausedOnly, setPausedOnly] = useState(false);
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  useListSearchShortcut(searchInputRef, { value: query, onClear: () => setQuery("") });

  useEffect(() => {
    setBreadcrumbs([{ label: "Work Contexts" }]);
  }, [setBreadcrumbs]);

  const { data: allProjects, isLoading, error } = useQuery({
    queryKey: queryKeys.projects.list(selectedCompanyId!),
    queryFn: () => projectsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const projects = useMemo(
    () => (allProjects ?? []).filter((p) => !p.archivedAt),
    [allProjects],
  );

  const counts = useMemo(() => {
    const byStatus = Object.fromEntries(PROJECT_STATUSES.map((status) => [status, 0])) as Record<ProjectStatus, number>;
    let paused = 0;
    for (const project of projects) {
      byStatus[project.status] += 1;
      if (project.pausedAt) paused += 1;
    }
    return { ...byStatus, paused };
  }, [projects]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return projects.filter((project) => {
      if (tab !== "all" && project.status !== tab) return false;
      if (pausedOnly && !project.pausedAt) return false;
      if (q === "") return true;
      return `${project.name} ${project.description ?? ""}`.toLowerCase().includes(q);
    });
  }, [projects, tab, pausedOnly, query]);

  if (!selectedCompanyId) {
    return <EmptyState icon={Hexagon} message="Select a company to view work contexts." />;
  }

  if (isLoading) {
    return <PageSkeleton variant="list" />;
  }

  const selectTab = (next: StatusTab) => {
    setTab((current) => (current === next ? "all" : next));
    if (next !== "all") setPausedOnly(false);
  };
  const resetFilters = () => { setTab("all"); setPausedOnly(false); setQuery(""); };

  return (
    <div className="space-y-2 tabular-nums">
      {/* 1-row 6-cell cockpit strip: counts double as status-filter shortcuts */}
      <div className="cockpit-strip tactile-card w-full h-auto grid grid-cols-2 sm:flex sm:h-8 gap-x-0 gap-y-1 border-border bg-card py-1 sm:gap-y-0 sm:py-0" role="group" aria-label="Work contexts by status">
        <StripCell
          label="Total"
          value={projects.length}
          active={tab === "all" && !pausedOnly}
          dot="bg-[var(--pw-token-accent)]"
          title="Show all work contexts"
          onClick={() => { setTab("all"); setPausedOnly(false); }}
        />
        {STATUS_TABS.flatMap((item) => item.value === "all" ? [] : [item.value]).map((status) => (
          <StripCell
            key={status}
            label={status.replace("_", " ")}
            value={counts[status]}
            active={tab === status && !pausedOnly}
            dot={status === "in_progress" ? "bg-[var(--pw-token-success)]" : status === "completed" ? "bg-[var(--pw-token-text-muted)]" : "bg-[var(--pw-token-warning)]"}
            title={`Show ${status.replace("_", " ")} work contexts`}
            onClick={() => selectTab(status)}
          />
        ))}
        <StripCell
          label="Paused"
          value={counts.paused}
          active={pausedOnly}
          dot={counts.paused > 0 ? "bg-[var(--pw-token-danger)]" : "bg-[var(--pw-token-border-strong)]"}
          title="Show work contexts paused by budget hard stop"
          onClick={() => setPausedOnly((current) => !current)}
        />
      </div>

      {/* Tight single-row 40px toolbar: status tabs · search · count · primary action. */}
      <div className="cockpit-toolbar tactile-card min-h-10 h-auto flex-wrap gap-y-1.5 py-1.5 sm:h-10 sm:flex-nowrap sm:py-0 w-full border-border bg-card px-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto overflow-y-hidden">
          {isMobile ? (
            <select
              aria-label="Filter work contexts by status"
              value={pausedOnly ? "paused" : tab}
              onChange={(e) => (e.target.value === "paused" ? setPausedOnly(true) : selectTab(e.target.value as StatusTab))}
              className={cn(CONTROL, "shrink-0")}
            >
              {STATUS_TABS.map((item) => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
              <option value="paused">Paused</option>
            </select>
          ) : (
            <div role="group" aria-label="Filter work contexts by status" className="flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-background p-0.5">
              {STATUS_TABS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  aria-pressed={!pausedOnly && tab === item.value}
                  onClick={() => selectTab(item.value)}
                  className={cn("h-6 cursor-pointer rounded px-2 text-xs whitespace-nowrap transition-colors", !pausedOnly && tab === item.value ? SEGMENT_ACTIVE : SEGMENT_IDLE)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
          <div className="relative flex basis-full min-w-0 items-center sm:basis-auto sm:flex-1">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Search work contexts"
              placeholder="Search name, description"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className={cn(CONTROL, "w-56 pl-7 pr-7 [&::-webkit-search-cancel-button]:appearance-none")}
            />
            {query ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Clear search"
                onClick={() => { setQuery(""); searchInputRef.current?.focus(); }}
                className="absolute right-1 top-1/2 size-5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
                <span className="sr-only">Clear search</span>
              </Button>
            ) : (
              <kbd aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-border bg-muted px-1 font-mono text-[10px] leading-4 text-muted-foreground">/</kbd>
            )}
          </div>
          <span aria-live="polite" className="hidden shrink-0 text-[11px] text-muted-foreground sm:block">
            <span className="font-mono text-foreground">{visible.length}</span> of {projects.length}
          </span>
        </div>
        <Button type="button" size="sm" onClick={openNewProject} disabled={!canWrite} title={!canWrite ? "Member, admin, or owner role required to create work contexts" : undefined} className="h-7 shrink-0 bg-primary px-2.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
          <Plus aria-hidden="true" className="size-3.5" />
          Add Work Context
        </Button>
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}

      {!isLoading && projects.length === 0 && (
        <EmptyState
          icon={Hexagon}
          {...EMPTY_STATE_PRESETS.projectsDefault}
          action={canWrite ? EMPTY_STATE_PRESETS.projectsDefault.action : undefined}
          onAction={canWrite ? openNewProject : undefined}
        />
      )}

      {projects.length > 0 && (
        <div aria-label="Work contexts" className={cn("overflow-hidden", LIST_FRAME)}>
          <div className={cn(ROW_TRACKS, "h-7 px-3 text-[10.5px] uppercase tracking-[0.08em] text-muted-foreground")}>
            <span>Name</span>
            <span className="hidden text-right sm:block">Target</span>
            <span className="hidden text-right sm:block">Updated</span>
            <span className="text-right">Status</span>
          </div>
          {visible.length === 0 && (
            <div aria-live="polite" className="flex flex-col items-center gap-2.5 px-3 py-6 text-center text-xs text-muted-foreground">
              <p className="text-pretty">No work contexts match this filter.</p>
              <Button type="button" size="sm" onClick={resetFilters} className="h-7 bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90">
                Reset filters
              </Button>
            </div>
          )}
          {visible.map((project) => (
            <Link
              key={project.id}
              to={projectUrl(project)}
              className={cn(ROW_TRACKS, "h-10 px-3 text-sm no-underline text-inherit transition-colors hover:bg-accent/50")}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className="size-2.5 shrink-0 rounded-sm border border-border" style={{ backgroundColor: project.color ?? "var(--pw-token-accent)" }} />
                <span className="min-w-0">
                  <span className="block truncate font-medium text-foreground">{project.name}</span>
                  {project.description && (
                    <span className="block truncate text-[11px] text-muted-foreground">{project.description}</span>
                  )}
                </span>
              </span>
              <span className="hidden text-right text-xs text-muted-foreground sm:block">
                {project.targetDate ? formatDate(project.targetDate) : "—"}
              </span>
              <span className="hidden text-right text-xs text-muted-foreground sm:block">{formatDate(project.updatedAt)}</span>
              <span className="flex justify-end">
                <StatusBadge status={project.status} />
              </span>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
