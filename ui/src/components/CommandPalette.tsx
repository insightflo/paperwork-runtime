import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import { Bot, Building2, Check, CircleDot, Hexagon, Loader2, Rocket } from "lucide-react";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { useSidebar } from "../context/SidebarContext";
import { useTheme } from "../context/ThemeContext";
import { ACTIVE_ISSUE_STATUS_FILTER, issuesApi } from "../api/issues";
import { agentsApi } from "../api/agents";
import { missionsApi } from "../api/missions";
import { projectsApi } from "../api/projects";
import { useWorkspaceCapabilities } from "../hooks/useWorkspaceCapabilities";
import { queryKeys } from "../lib/queryKeys";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from "@/components/ui/command";
import { Identity } from "./Identity";
import { agentUrl, cn, projectUrl } from "../lib/utils";
import {
  COMMAND_PALETTE_CREATE_ACTIONS,
  COMMAND_PALETTE_PAGES,
  COMMAND_PALETTE_SEARCH_DEBOUNCE_MS,
  COMMAND_PALETTE_WORKSTATION_ACTIONS,
  PAPERWORK_INSPECTOR_TOGGLE_EVENT,
  type CreateActionId,
  type WorkstationActionId,
} from "./command-palette-items";
import { OPEN_SHORTCUTS_EVENT, TOGGLE_SIDEBAR_EVENT } from "./LayoutChrome";

const SHORTCUT_KBD_CLASS =
  "ml-auto rounded-md border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] leading-none text-muted-foreground tabular-nums dark:border-white/10 dark:text-primary";

const DIALOG_CLASS =
  "tactile-card rounded-[12px] border-[var(--pw-hairline)] bg-card/95 text-card-foreground shadow-lg backdrop-blur-md dark:border-white/10 dark:bg-card dark:bg-none [&>div:first-child]:bg-transparent [&_[data-slot=command-input-wrapper]]:h-12 [&_[data-slot=command-input-wrapper]]:border-[var(--pw-hairline)] [&_[data-slot=command-input-wrapper]]:bg-muted/60 dark:[&_[data-slot=command-input-wrapper]]:bg-background [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:text-muted-foreground [&_[data-slot=command-item]]:rounded-[10px] [&_[data-slot=command-item]]:tabular-nums [&_[data-slot=command-item][data-selected=true]]:bg-[var(--pw-cobalt-soft)] [&_[data-slot=command-item][data-selected=true]]:text-foreground";

function ShortcutHint({ shortcut }: { shortcut?: string }) {
  return shortcut ? <kbd aria-hidden="true" className={SHORTCUT_KBD_CLASS}>{shortcut}</kbd> : null;
}

function useSafeTheme() {
  try {
    return useTheme();
  } catch {
    return null;
  }
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const navigate = useNavigate();
  const { companies = [], selectedCompanyId, canWrite, canAdmin, setSelectedCompanyId } = useCompany();
  const { openNewMission, openNewIssue, openNewAgent, openNewProject } = useDialog();
  const { isMobile, setSidebarOpen, toggleSidebar } = useSidebar();
  const { can } = useWorkspaceCapabilities(open ? selectedCompanyId : null);
  const themeCtx = useSafeTheme();
  const searchQuery = query.trim();
  const allowWrite = canWrite === true;
  const allowCreateAgent = canAdmin === true || can("agent:create");
  const visibleCreateActions = useMemo(
    () =>
      COMMAND_PALETTE_CREATE_ACTIONS.filter((action) =>
        action.id === "agent" ? allowCreateAgent : allowWrite,
      ),
    [allowWrite, allowCreateAgent],
  );

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      setOpen((prev) => {
        const next = !prev;
        if (next && isMobile) setSidebarOpen(false);
        return next;
      });
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isMobile, setSidebarOpen]);

  useEffect(() => {
    if (!open) { setQuery(""); setDebouncedQuery(""); }
  }, [open]);

  useEffect(() => {
    if (!open || searchQuery.length === 0) { setDebouncedQuery(""); return; }
    const timer = window.setTimeout(() => setDebouncedQuery(searchQuery), COMMAND_PALETTE_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [open, searchQuery]);

  const queryEnabled = !!selectedCompanyId && open;
  const { data: issues = [] } = useQuery({ queryKey: queryKeys.issues.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), queryFn: () => issuesApi.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }), enabled: queryEnabled });
  const { data: searchedIssues = [], isFetching: isSearchingIssues } = useQuery({ queryKey: queryKeys.issues.search(selectedCompanyId!, debouncedQuery), queryFn: () => issuesApi.list(selectedCompanyId!, { q: debouncedQuery }), enabled: queryEnabled && debouncedQuery.length > 0 });
  const { data: missions = [] } = useQuery({ queryKey: queryKeys.missions.list(selectedCompanyId!), queryFn: () => missionsApi.list(selectedCompanyId!), enabled: queryEnabled });
  const { data: agents = [] } = useQuery({ queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: queryEnabled });
  const { data: allProjects = [] } = useQuery({ queryKey: queryKeys.projects.list(selectedCompanyId!), queryFn: () => projectsApi.list(selectedCompanyId!), enabled: queryEnabled });

  const projects = useMemo(() => allProjects.filter((p) => !p.archivedAt), [allProjects]);
  const switchableCompanies = useMemo(() => companies.filter((c) => c.status !== "archived"), [companies]);
  const visibleIssues = useMemo(
    () => (debouncedQuery.length > 0 ? searchedIssues : issues),
    [issues, searchedIssues, debouncedQuery],
  );
  const isSearching = Boolean(selectedCompanyId) && searchQuery.length > 0 && (debouncedQuery !== searchQuery || isSearchingIssues);
  const agentName = (id: string | null) => (id ? agents.find((a) => a.id === id)?.name ?? null : null);

  const go = (path: string) => { setOpen(false); navigate(path); };
  const runCreateAction = (id: CreateActionId) => {
    if (id === "agent" ? !allowCreateAgent : !allowWrite) return;
    setOpen(false);
    if (id === "mission") openNewMission();
    else if (id === "issue") openNewIssue();
    else if (id === "agent") openNewAgent();
    else openNewProject();
  };
  const runWorkstationAction = (id: WorkstationActionId) => {
    setOpen(false);
    if (id === "toggle-theme") themeCtx?.toggleTheme();
    else if (id === "toggle-sidebar") {
      if (isMobile && toggleSidebar) toggleSidebar();
      else window.dispatchEvent(new CustomEvent(TOGGLE_SIDEBAR_EVENT));
    } else if (id === "toggle-inspector") window.dispatchEvent(new CustomEvent(PAPERWORK_INSPECTOR_TOGGLE_EVENT));
    else if (id === "keyboard-shortcuts") window.dispatchEvent(new CustomEvent(OPEN_SHORTCUTS_EVENT));
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(v) => { setOpen(v); if (v && isMobile) setSidebarOpen(false); }}
      title="Paperwork command palette"
      description="Search Paperwork missions, work, agents, and work contexts"
      className={DIALOG_CLASS}
    >
      <CommandInput
        placeholder="Search missions, work, agents, work contexts..."
        aria-label="Search missions, work, agents, work contexts"
        value={query}
        onValueChange={setQuery}
        className="tabular-nums text-foreground placeholder:text-muted-foreground"
      />
      <CommandList className="scrollbar-auto-hide max-h-[360px] pb-1">
        {isSearching ? (
          <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 py-5 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            <span>Searching…</span>
          </div>
        ) : (
          <CommandEmpty>No results found.</CommandEmpty>
        )}

        {visibleCreateActions.length > 0 && (
          <>
            <CommandGroup heading="Actions">
              {visibleCreateActions.map(({ id, label, icon: Icon, iconClassName, shortcut, keywords }) => (
                <CommandItem key={id} value={[label, ...(keywords ?? [])].join(" ")} onSelect={() => runCreateAction(id)}>
                  <Icon className={cn("mr-2 size-4", iconClassName)} aria-hidden="true" />
                  <span>{label}</span>
                  <ShortcutHint shortcut={shortcut} />
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandSeparator />
          </>
        )}

        <CommandGroup heading="Workstation">
          {COMMAND_PALETTE_WORKSTATION_ACTIONS.map(({ id, label, icon: Icon, shortcut, keywords }) => (
            <CommandItem key={id} value={[label, ...(keywords ?? [])].join(" ")} onSelect={() => runWorkstationAction(id)}>
              <Icon className="mr-2 size-4" aria-hidden="true" />
              <span>{id === "toggle-theme" && themeCtx ? `Toggle Theme (${themeCtx.theme === "dark" ? "Light" : "Dark"})` : label}</span>
              <ShortcutHint shortcut={shortcut} />
            </CommandItem>
          ))}
        </CommandGroup>

        {switchableCompanies.length > 1 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Switch Company">
              {switchableCompanies.map((company) => (
                <CommandItem key={company.id} value={`Switch Company ${company.name} ${company.issuePrefix}`} onSelect={() => { setOpen(false); setSelectedCompanyId?.(company.id); }}>
                  <Building2 className="mr-2 size-4" aria-hidden="true" />
                  <span className="flex-1 truncate">{company.name}</span>
                  <span className="ml-2 font-mono text-[10px] uppercase text-muted-foreground tabular-nums">{company.issuePrefix}</span>
                  {company.id === selectedCompanyId && <Check className="ml-2 size-3.5 text-primary" aria-hidden="true" />}
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        <CommandSeparator />
        <CommandGroup heading="Pages">
          {COMMAND_PALETTE_PAGES.map(({ path, label, icon: Icon, iconClassName, shortcut, keywords }) => (
            <CommandItem key={path} value={[label, path, ...(keywords ?? [])].join(" ")} onSelect={() => go(path)}>
              <Icon className={cn("mr-2 size-4", iconClassName)} aria-hidden="true" />
              <span>{label}</span>
              <ShortcutHint shortcut={shortcut} />
            </CommandItem>
          ))}
        </CommandGroup>

        {missions.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Missions">
              {missions.slice(0, 10).map((m) => (
                <CommandItem key={m.id} value={`${m.title} ${m.status} ${m.id}`} onSelect={() => go(`/missions/${m.id}`)}>
                  <Rocket className="mr-2 size-4 text-primary" aria-hidden="true" />
                  <span className="flex-1 truncate">{m.title}</span>
                  <span className="ml-2 font-mono text-[10px] uppercase text-muted-foreground tabular-nums">{m.status}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {visibleIssues.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Work">
              {visibleIssues.slice(0, 10).map((issue) => {
                const assignee = agentName(issue.assigneeAgentId);
                return (
                  <CommandItem key={issue.id} value={debouncedQuery.length > 0 ? `${debouncedQuery} ${issue.identifier ?? ""} ${issue.title}` : undefined} onSelect={() => go(`/issues/${issue.identifier ?? issue.id}`)}>
                    <CircleDot className="mr-2 size-4" aria-hidden="true" />
                    <span className="mr-2 font-mono text-xs text-muted-foreground tabular-nums">{issue.identifier ?? issue.id.slice(0, 8)}</span>
                    <span className="flex-1 truncate">{issue.title}</span>
                    {assignee && <Identity name={assignee} size="sm" className="ml-2 hidden sm:inline-flex" />}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        )}

        {agents.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Agents">
              {agents.slice(0, 10).map((agent) => (
                <CommandItem key={agent.id} onSelect={() => go(agentUrl(agent))}>
                  <Bot className="mr-2 size-4" aria-hidden="true" />
                  <span>{agent.name}</span>
                  <span className="ml-2 text-xs text-muted-foreground tabular-nums">{agent.role}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}

        {projects.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Work Contexts">
              {projects.slice(0, 10).map((project) => (
                <CommandItem key={project.id} onSelect={() => go(projectUrl(project))}>
                  <Hexagon className="mr-2 size-4" aria-hidden="true" />
                  <span>{project.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
