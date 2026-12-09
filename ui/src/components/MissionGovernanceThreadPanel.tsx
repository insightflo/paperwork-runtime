import { useMemo, useState } from "react";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, History, ShieldCheck } from "lucide-react";
import { missionsApi, type MissionGovernanceThreadEvent } from "../api/missions";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { ExceptionHuddleBadge, type ExceptionHuddleBadgeProps } from "./ExceptionHuddleBadge";

type GovernanceSeverityFilter = "all" | "critical" | "warning" | "info";

const SEVERITY_FILTERS: readonly { key: GovernanceSeverityFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "critical", label: "Critical" },
  { key: "warning", label: "Warning" },
  { key: "info", label: "Info" },
];

interface MissionGovernanceThreadPanelProps {
  missionId: string;
  activeHuddle?: Omit<ExceptionHuddleBadgeProps, "className"> | null;
}

function severityBucket(severity: MissionGovernanceThreadEvent["severity"]): Exclude<GovernanceSeverityFilter, "all"> {
  if (severity === "blocked" || severity === "failed") return "critical";
  if (severity === "attention") return "warning";
  return "info";
}

function formatThreadDate(value: string | null | undefined) {
  if (!value) return "—";
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

function sourceLabel(event: MissionGovernanceThreadEvent) {
  const { type, id, externalId } = event.sourceRef;
  return `${type}:${externalId ?? id}`;
}

function actorLabel(event: MissionGovernanceThreadEvent) {
  if (!event.actor) return "System evidence";
  const role = event.actor.authorityRole ?? event.actor.role;
  const actorId = event.actor.id ? ` · ${event.actor.id}` : "";
  return `${event.actor.type}${role ? `/${role}` : ""}${actorId}`;
}

function severityClass(severity: MissionGovernanceThreadEvent["severity"]) {
  if (severity === "blocked" || severity === "failed") return "text-destructive";
  if (severity === "approved" || severity === "completed") return "text-emerald-600";
  if (severity === "attention") return "text-amber-600";
  return "text-muted-foreground";
}

function matchesGovernanceFilter(event: MissionGovernanceThreadEvent, filter: GovernanceSeverityFilter, query: string): boolean {
  if (filter !== "all" && severityBucket(event.severity) !== filter) return false;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return `${event.title} ${event.summary} ${event.eventType} ${event.severity ?? ""} ${sourceLabel(event)} ${actorLabel(event)}`.toLowerCase().includes(needle);
}

function CountCard({ label, value, detail }: { label: string; value: number; detail: string }) {
  return (
    <div className="rounded border border-border/70 bg-card p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      <p className="text-xs tabular-nums text-muted-foreground">{detail}</p>
    </div>
  );
}

function EventList({ title, events, emptyText }: { title: string; events: MissionGovernanceThreadEvent[]; emptyText: string }) {
  return (
    <section className="space-y-2">
      <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">{title}</p>
      {events.length > 0 ? (
        <ul className="space-y-2">
          {events.slice(0, 5).map((event) => (
            <li key={event.id} className="rounded border border-border/70 bg-card/60 p-3 text-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium">{event.title}</p>
                  <p className="mt-1 text-xs text-muted-foreground">{event.summary}</p>
                </div>
                <span className={`text-xs ${severityClass(event.severity)}`}>{event.severity ?? event.eventType}</span>
              </div>
              <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="tabular-nums">{formatThreadDate(event.timestamp)}</span>
                <span>{sourceLabel(event)}</span>
                <span>{actorLabel(event)}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground" aria-live="polite">{emptyText}</p>
      )}
    </section>
  );
}

export function MissionGovernanceThreadPanel({ missionId, activeHuddle }: MissionGovernanceThreadPanelProps) {
  const lang = useCompanyLanguage();
  const [searchQuery, setSearchQuery] = useState("");
  const [severityFilter, setSeverityFilter] = useState<GovernanceSeverityFilter>("all");
  const { data: thread, isLoading, error } = useQuery({
    queryKey: queryKeys.missions.governanceThread(missionId),
    queryFn: () => missionsApi.getGovernanceThread(missionId),
    enabled: !!missionId,
  });

  const latestEvents = thread?.summary?.latestEvents ?? [];
  const openDecisions = thread?.summary?.openDecisions ?? [];

  const severityCounts = useMemo<Record<GovernanceSeverityFilter, number>>(() => {
    const unique = new Map<string, MissionGovernanceThreadEvent>();
    for (const event of [...latestEvents, ...openDecisions]) unique.set(event.id, event);
    const counts: Record<GovernanceSeverityFilter, number> = { all: unique.size, critical: 0, warning: 0, info: 0 };
    for (const event of unique.values()) counts[severityBucket(event.severity)] += 1;
    return counts;
  }, [latestEvents, openDecisions]);

  const filteredLatest = useMemo(
    () => latestEvents.filter((event) => matchesGovernanceFilter(event, severityFilter, searchQuery)),
    [latestEvents, severityFilter, searchQuery],
  );
  const filteredDecisions = useMemo(
    () => openDecisions.filter((event) => matchesGovernanceFilter(event, severityFilter, searchQuery)),
    [openDecisions, severityFilter, searchQuery],
  );

  if (isLoading) {
    return (
      <section className="rounded-md border border-border p-4" aria-label="Governance Thread">
        <div className="flex items-center gap-2"><History className="size-4 text-muted-foreground" aria-hidden="true" /><h3 className="text-sm font-medium">Governance Thread</h3></div>
        <p className="mt-3 text-sm text-muted-foreground" aria-live="polite">Loading governance thread…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="rounded-md border border-border p-4" aria-label="Governance Thread">
        <div className="flex items-center gap-2"><AlertTriangle className="size-4 text-destructive" aria-hidden="true" /><h3 className="text-sm font-medium">Governance Thread</h3></div>
        <p className="mt-3 text-sm text-destructive" role="alert">{error instanceof Error ? error.message : "Failed to load governance thread."}</p>
      </section>
    );
  }

  const totalEventCount = thread?.summary?.totalEventCount ?? thread?.events?.length ?? 0;
  const hasEvents = totalEventCount > 0 || latestEvents.length > 0 || openDecisions.length > 0;
  const isFiltered = searchQuery.trim().length > 0 || severityFilter !== "all";
  const clearFilters = () => { setSearchQuery(""); setSeverityFilter("all"); };
  const readOnlyBadge = <span className="rounded-full border border-border px-2 py-1 text-xs text-muted-foreground">read-only</span>;

  return (
    <section className="rounded-md border border-border p-4 space-y-4" aria-label="Governance Thread">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-muted-foreground" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-medium">Governance Thread</h3>
            <p className="text-xs text-muted-foreground">{L(lang, { en: "Diagnostic evidence and decision history only", ko: "진단 근거와 결정 이력만 표시합니다" })}</p>
          </div>
        </div>
        {activeHuddle ? <div className="flex flex-wrap items-center justify-end gap-2"><ExceptionHuddleBadge {...activeHuddle} />{readOnlyBadge}</div> : readOnlyBadge}
      </div>

      <div className="grid gap-3 md:grid-cols-3">
        <CountCard label="Events" value={totalEventCount} detail={`${totalEventCount} total events`} />
        <CountCard label="Latest" value={latestEvents.length} detail={`${latestEvents.length} latest events`} />
        <CountCard label={L(lang, { en: "Open decisions", ko: "미결 결정" })} value={openDecisions.length} detail={`${openDecisions.length} open decisions`} />
      </div>

      {!hasEvents ? (
        <p className="rounded border border-border/70 p-3 text-sm text-muted-foreground" aria-live="polite">No governance events observed yet.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-muted/40 p-2">
            <input
              type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape" && !e.nativeEvent.isComposing && searchQuery) { e.preventDefault(); setSearchQuery(""); } }}
              aria-label="Search governance events" data-testid="governance-search-input"
              placeholder={L(lang, { en: "Search governance events...", ko: "거버넌스 이벤트 검색..." })}
              className="h-7 min-w-[160px] flex-1 rounded-md border border-input bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div role="group" aria-label="Filter by severity" className="flex flex-wrap items-center gap-1">
              {SEVERITY_FILTERS.map((item) => {
                const active = severityFilter === item.key;
                return (
                  <button
                    key={item.key} type="button" aria-pressed={active} data-governance-severity={item.key}
                    onClick={() => setSeverityFilter(item.key)}
                    className={cn(
                      "inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active ? "border-primary bg-primary text-primary-foreground font-medium" : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <span>{item.label}</span>
                    <span className="font-mono text-[10px] tabular-nums opacity-85">{severityCounts[item.key]}</span>
                  </button>
                );
              })}
            </div>
            {isFiltered && (
              <button type="button" data-testid="governance-clear-filters" onClick={clearFilters} className="inline-flex h-7 items-center rounded-md border border-border bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                Clear
              </button>
            )}
          </div>

          {isFiltered && filteredLatest.length === 0 && filteredDecisions.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 bg-card/60 p-3" role="status" aria-live="polite">
              <p className="text-sm text-muted-foreground">No governance events match the current filter.</p>
              <button type="button" data-testid="governance-empty-clear" onClick={clearFilters} className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                Clear filters
              </button>
            </div>
          ) : (
            <div className="grid gap-4 xl:grid-cols-2">
              <EventList title="Latest events" events={filteredLatest} emptyText={isFiltered ? "No matching latest events." : "No latest governance events summarized yet."} />
              <EventList title="Open decisions" events={filteredDecisions} emptyText={isFiltered ? "No matching open decisions." : "No open governance decisions."} />
            </div>
          )}
        </>
      )}
    </section>
  );
}
