import { useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { missionsApi, type MissionStatus } from "../api/missions";
import { activityApi } from "../api/activity";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useDialog } from "../context/DialogContext";
import { MissionRevisionActions } from "../components/MissionRevisionActions";
import { MissionRevisionStart } from "../components/MissionRevisionStart";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { InlineEditor } from "../components/InlineEditor";
import { PageSkeleton } from "../components/PageSkeleton";
import { CopyText } from "../components/CopyText";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { GitBranch, ListTree, RefreshCw, Rocket, Settings } from "lucide-react";
import { MissionWorkTab } from "../components/missions/MissionWorkTab";
import { MissionExecutionOverview } from "../components/MissionExecutionOverview";
import { WorkflowDagPanel } from "../components/WorkflowDagPanel";
import { MISSION_PILL_TONE, MissionExecutionRulesPanel } from "../components/missions/MissionExecutionRulesPanel";
import { formatMissionDate as formatDate } from "../lib/missionDate";
import { copyTextToClipboard, formatMissionSpecYaml, pickActiveWorkflowRun } from "../lib/mission-spec-export";

export const MISSION_DETAIL_TABS = ["overview", "issues", "workflow", "worktree"] as const;
export type MissionDetailTab = (typeof MISSION_DETAIL_TABS)[number];

export function resolveMissionDetailTab(raw: string | null | undefined): MissionDetailTab {
  return (MISSION_DETAIL_TABS as readonly string[]).includes(raw ?? "") ? (raw as MissionDetailTab) : "overview";
}

const STATUS_OPTIONS: { value: MissionStatus; label: string }[] = [
  { value: "planning", label: "Planning" }, { value: "active", label: "Active" }, { value: "paused", label: "Paused" },
  { value: "completed", label: "Completed" }, { value: "cancelled", label: "Cancelled" },
];
const PRIMARY_TRANSITION: Partial<Record<MissionStatus, { to: MissionStatus; label: string }>> = {
  planning: { to: "active", label: "Activate" },
  paused: { to: "active", label: "Resume" },
  active: { to: "completed", label: "Complete" },
};

function StatusPill({ status }: { status: string }) {
  return (
    <span className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 text-[10.5px] font-semibold capitalize shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] ${MISSION_PILL_TONE[status.toLowerCase()] ?? "text-muted-foreground"}`}>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
      {status.replace(/_/g, " ")}
    </span>
  );
}

function CopySpecIcon({ copied }: { copied: boolean }) {
  return copied ? (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="size-3.5" aria-hidden="true">
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function formatDuration(start: string | Date | null, end: string | Date | null): string | null {
  if (!start) return null;
  const minutes = Math.floor(((end ? new Date(end).getTime() : Date.now()) - new Date(start).getTime()) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 0) return null;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function MissionDetail() {
  const { missionId } = useParams<{ missionId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { selectedCompanyId, selectedCompany, canWrite = true } = useCompany();
  const { openNewMission } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const toast = useOptionalToast();
  const [selectedIssueId, setSelectedIssueIdState] = useState<string | null>(() => searchParams.get("issue"));
  const [specCopyState, setSpecCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [specCopyNotice, setSpecCopyNotice] = useState("");
  const specCopyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(specCopyTimerRef.current), []);

  const { data: mission, isLoading, isFetching: isMissionFetching, error } = useQuery({
    queryKey: queryKeys.missions.detail(missionId!), queryFn: () => missionsApi.get(missionId!), enabled: !!missionId,
  });
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId,
  });
  const { data: revisionRunData } = useQuery({
    queryKey: queryKeys.missions.workflowRuns(missionId!), queryFn: () => missionsApi.listWorkflowRuns(missionId!), enabled: !!missionId,
  });
  const { data: missionActivity, isFetching: isMissionActivityFetching } = useQuery({
    queryKey: queryKeys.missions.activity(missionId!),
    queryFn: () => activityApi.list(selectedCompanyId!, { entityType: "mission", entityId: missionId! }),
    enabled: !!selectedCompanyId && !!missionId,
  });

  const agentMap = agents ? Object.fromEntries(agents.map((a) => [a.id, a.name])) : {};

  const updateMission = useMutation({
    mutationFn: (data: { title?: string; description?: string; status?: MissionStatus }) => missionsApi.update(missionId!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.detail(missionId!) });
      if (selectedCompanyId) queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(selectedCompanyId) });
    },
    onError: (err) => {
      toast?.pushToast({ title: "Mission update failed", body: err instanceof Error ? err.message : "Unknown error", tone: "error" });
    },
  });

  useEffect(() => {
    setBreadcrumbs([{ label: "Missions", href: "/missions" }, { label: mission?.title ?? missionId ?? "Mission" }]);
  }, [setBreadcrumbs, mission, missionId]);

  useEffect(() => {
    setSelectedIssueIdState(searchParams.get("issue"));
  }, [missionId, searchParams]);

  const activeTab = resolveMissionDetailTab(searchParams.get("tab"));
  const selectedToolStepKey = searchParams.get("toolStep");

  function updateSearchParams(updates: Record<string, string | null>) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      for (const [key, value] of Object.entries(updates)) {
        if (value) next.set(key, value); else next.delete(key);
      }
      return next;
    }, { replace: true });
  }
  function setActiveTab(nextTab: string) {
    const normalized = resolveMissionDetailTab(nextTab);
    updateSearchParams({ tab: normalized === "overview" ? null : normalized });
  }
  function handleSelectIssue(issueId: string | null) {
    setSelectedIssueIdState(issueId);
    updateSearchParams({ issue: issueId, toolStep: null });
  }
  function handleSelectToolStep(key: string | null) {
    updateSearchParams(key ? { tab: "issues", toolStep: key } : { toolStep: null });
  }

  function refreshMissionDetail() {
    if (!missionId) return;
    for (const key of [
      queryKeys.missions.detail(missionId), queryKeys.missions.issues(missionId),
      queryKeys.missions.workflowRuns(missionId), queryKeys.missions.governanceThread(missionId),
      queryKeys.missions.delegations(missionId), queryKeys.missions.activity(missionId),
    ]) {
      queryClient.invalidateQueries({ queryKey: key });
    }
    if (selectedCompanyId) queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(selectedCompanyId) });
  }

  const isRefreshingMissionDetail = isMissionFetching || isMissionActivityFetching;

  if (!missionId) return <div aria-live="polite" className="p-4 text-sm text-muted-foreground">No mission selected.</div>;
  if (isLoading) return <PageSkeleton variant="detail" />;
  if (error || !mission) {
    return <div className="p-4"><p role="alert" className="text-sm text-destructive">{error instanceof Error ? error.message : "Failed to load mission"}</p></div>;
  }

  const plan = mission.activeMissionPlan;
  const primaryTransition = PRIMARY_TRANSITION[mission.status] ?? null;
  const activeRun = pickActiveWorkflowRun(revisionRunData);
  const metricLabel = "text-[10px] uppercase text-muted-foreground";

  async function handleCopySpecYaml() {
    if (!mission) return;
    const yaml = formatMissionSpecYaml({ ...mission, ownerAgentName: agentMap[mission.ownerAgentId] ?? mission.ownerAgentName }, activeRun);
    const copied = await copyTextToClipboard(yaml);
    clearTimeout(specCopyTimerRef.current);
    setSpecCopyState(copied ? "copied" : "failed");
    setSpecCopyNotice(copied ? "Copied mission spec YAML" : "Failed to copy mission spec YAML");
    toast?.pushToast(copied ? { title: "Copied mission spec (YAML)", tone: "success" } : { title: "Failed to copy mission spec", tone: "error" });
    specCopyTimerRef.current = setTimeout(() => setSpecCopyState("idle"), 1800);
  }

  return (
    <div className="space-y-3 tabular-nums">
      <header className="-mx-4 -mt-4 flex min-h-12 h-auto flex-wrap gap-y-1.5 py-1.5 sm:h-12 sm:flex-nowrap sm:py-0 items-center gap-x-2 border-b border-border bg-card/95 px-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:bg-card/95 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] md:sticky md:top-0 md:z-10 md:-mx-6 md:-mt-6 md:px-6">
        <nav aria-label="Mission breadcrumb" className="flex min-w-0 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Link to="/missions" className="shrink-0 hover:text-foreground">Missions</Link>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground">/</span>
          <CopyText text={missionId} copiedLabel="Copied ID" className="shrink-0 font-mono tabular-nums">{missionId.slice(0, 8)}</CopyText>
        </nav>
        <div className="min-w-0 flex-1 truncate">
          {canWrite
            ? <InlineEditor value={mission.title} onSave={(title) => updateMission.mutate({ title })} className="text-sm font-semibold leading-tight text-foreground" placeholder="Mission title" />
            : <span className="text-sm font-semibold leading-tight text-foreground" title="Member, admin, or owner role required to edit missions">{mission.title}</span>}
        </div>
        <StatusPill status={mission.status} />
        <Button type="button" variant="outline" size="sm" aria-label="Copy mission spec YAML" title="Copy mission spec (YAML)"
          className="h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => void handleCopySpecYaml()}>
          <CopySpecIcon copied={specCopyState === "copied"} />
          <span className="hidden sm:inline">{specCopyState === "copied" ? "Copied YAML" : specCopyState === "failed" ? "Copy failed" : "Copy Spec"}</span>
        </Button>
        <span role="status" aria-live="polite" className="sr-only">{specCopyNotice}</span>
        {primaryTransition && (
          <Button type="button" size="sm" className="h-7 shrink-0 bg-blue-600 px-2.5 text-xs font-semibold text-white hover:bg-blue-700"
            onClick={() => updateMission.mutate({ status: primaryTransition.to })} disabled={!canWrite || updateMission.isPending} title={!canWrite ? "Member, admin, or owner role required to change mission status" : undefined}>
            {primaryTransition.label}
          </Button>
        )}
        <Button type="button" variant="ghost" size="icon-xs" className="shrink-0 text-muted-foreground hover:text-foreground"
          onClick={refreshMissionDetail} disabled={isRefreshingMissionDetail} title="Refresh mission detail" aria-label="Refresh mission detail">
          <RefreshCw aria-hidden="true" className={`size-3.5 ${isRefreshingMissionDetail ? "animate-spin" : ""}`} />
          <span className="sr-only">Refresh mission detail</span>
        </Button>
      </header>

      <div className="cockpit-strip w-full min-h-8 h-auto flex-wrap gap-y-1 py-1 gap-x-0 border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:bg-card dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]" role="group" aria-label="Mission summary">
        <span className="cockpit-cell min-w-0">
          <span className={metricLabel}>Main executor</span>
          <b className="truncate" title={agentMap[mission.ownerAgentId] ?? mission.ownerAgentId ?? undefined}>{agentMap[mission.ownerAgentId] ?? mission.ownerAgentId ?? "—"}</b>
        </span>
        <span className="cockpit-cell min-w-0"><span className={metricLabel}>Duration</span><b>{formatDuration(mission.startedAt, mission.completedAt) ?? "—"}</b></span>
        <span className="cockpit-cell min-w-0"><span className={metricLabel}>Plan</span><b>{plan?.available ? `rev ${plan.revision ?? "—"}` : "none"}</b></span>
        <span className="cockpit-cell min-w-0"><span className={metricLabel}>Exec units</span><b>{plan?.executionUnitCount ?? 0}</b>{plan?.blockedOrFailedUnitCount ? <span className="text-red-600 dark:text-red-300">{plan.blockedOrFailedUnitCount} blocked/failed</span> : null}</span>
        {mission.project && (
          <span className="cockpit-cell min-w-0">
            <span aria-hidden="true" className="size-3 shrink-0 rounded-sm bg-indigo-500" style={mission.project.color ? { backgroundColor: mission.project.color } : undefined} />
            <span className={metricLabel}>Project</span>
            <b className="truncate" title={mission.project.name}>{mission.project.name}</b>
          </span>
        )}
        <span className="cockpit-cell hidden min-w-0 sm:inline-flex"><span className={metricLabel}>Started</span><b>{mission.startedAt ? formatDate(mission.startedAt) : "—"}</b></span>
        <span className="cockpit-cell hidden min-w-0 sm:inline-flex"><span className={metricLabel}>Created</span><b>{formatDate(mission.createdAt)}</b></span>
        {mission.completedAt && <span className="cockpit-cell hidden min-w-0 sm:inline-flex"><span className={metricLabel}>Completed</span><b>{formatDate(mission.completedAt)}</b></span>}
      </div>

      <section className="tactile-card border-border bg-muted/40 dark:bg-card px-3 py-2">
        <p className="text-[11px] font-semibold uppercase text-muted-foreground">Description</p>
        <div className="mt-1.5 max-h-[32dvh] min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain">
          {canWrite
            ? <InlineEditor value={mission.description ?? ""} onSave={(description) => updateMission.mutate({ description })} className="max-w-full whitespace-pre-wrap break-words text-pretty text-sm leading-relaxed [overflow-wrap:anywhere]" placeholder="Add a description..." multiline />
            : <p className="max-w-full whitespace-pre-wrap break-words text-pretty text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]" title="Member, admin, or owner role required to edit missions">{mission.description || "—"}</p>}
        </div>
      </section>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
        <div className="cockpit-toolbar h-auto min-h-8 min-w-0 flex-wrap py-1">
          <div className="w-full min-w-0 max-w-full overflow-x-auto pb-1.5 sm:w-auto sm:overflow-visible sm:pb-0">
            <TabsList variant="line" className="h-7 shrink-0">
              <TabsTrigger value="overview" className="gap-1.5 text-xs"><Rocket className="size-3.5" aria-hidden="true" />Overview</TabsTrigger>
              <TabsTrigger value="issues" className="gap-1.5 text-xs"><ListTree className="size-3.5" aria-hidden="true" />Work</TabsTrigger>
              <TabsTrigger value="workflow" className="gap-1.5 text-xs"><GitBranch className="size-3.5" aria-hidden="true" />Execution Flow</TabsTrigger>
              <TabsTrigger value="worktree" className="gap-1.5 text-xs"><Settings className="size-3.5" aria-hidden="true" />Execution Rules</TabsTrigger>
            </TabsList>
          </div>
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5">
            <MissionRevisionActions companyId={selectedCompanyId} mission={mission} workflowRuns={revisionRunData ?? []} issuePrefix={selectedCompany?.issuePrefix} onNewMission={openNewMission} />
            {STATUS_OPTIONS.filter((s) => s.value !== mission.status && s.value !== primaryTransition?.to).map((s) => (
              <Button type="button" key={s.value} variant="ghost" size="xs" className="h-6 shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
                onClick={() => updateMission.mutate({ status: s.value })} disabled={!canWrite || updateMission.isPending}
                title={!canWrite ? "Member, admin, or owner role required to change mission status" : undefined}>
                Set {s.label}
              </Button>
            ))}
          </div>
        </div>

        <TabsContent value="overview" className="mt-4 [&>div>div:first-child>div]:rounded-lg [&>div>div:first-child>div]:border [&>div>div:first-child>div]:border-border [&>div>div:first-child>div]:bg-muted/40 dark:[&>div>div:first-child>div]:bg-card [&>div>div:first-child>div]:shadow-[inset_0_1px_0_var(--pw-specular)] [&>div>div:first-child>div]:tabular-nums">
          <MissionExecutionOverview missionId={missionId} mission={mission} />
        </TabsContent>

        <TabsContent value="issues" className="mt-4">
          <MissionWorkTab missionId={missionId} workflowRuns={revisionRunData ?? []} selectedIssueId={selectedIssueId} onSelectIssue={handleSelectIssue} selectedToolStepKey={selectedToolStepKey} onSelectToolStep={handleSelectToolStep} />
        </TabsContent>

        <TabsContent value="workflow" className="mt-4">
          {mission.sourceMissionId && <MissionRevisionStart missionId={mission.id} onStarted={() => { void queryClient.invalidateQueries(); }} />}
          <WorkflowDagPanel missionId={missionId} />
        </TabsContent>

        <TabsContent value="worktree" className="mt-4">
          <MissionExecutionRulesPanel plan={mission.activeMissionPlan} auditEvents={missionActivity ?? []} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
