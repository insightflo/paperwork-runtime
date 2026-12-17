import { createElement, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "@/lib/router";
import { useMutation, useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { ACTIVE_ISSUE_STATUS_FILTER, issuesApi } from "../../api/issues";
import { activityApi } from "../../api/activity";
import { heartbeatsApi } from "../../api/heartbeats";
import { agentsApi } from "../../api/agents";
import { authApi } from "../../api/auth";
import { projectsApi } from "../../api/projects";
import { useCompany } from "../../context/CompanyContext";
import { usePanel } from "../../context/PanelContext";
import { useDialog } from "../../context/DialogContext";
import { useToast } from "../../context/ToastContext";
import { useBreadcrumbs } from "../../context/BreadcrumbContext";
import { assigneeValueFromSelection, suggestedCommentAssigneeValue } from "../../lib/assignees";
import { queryKeys } from "../../lib/queryKeys";
import { readIssueDetailBreadcrumb } from "../../lib/issueDetailBreadcrumb";
import { useProjectOrder } from "../../hooks/useProjectOrder";
import { IssueProperties } from "../IssueProperties";
import { anyRunActive, isRunActive, issueHasActiveRun } from "../LiveRunWidget";
import {
  buildAgentMap,
  buildChildIssues,
  buildCommentReassignOptions,
  buildCommentsWithRunMeta,
  buildMentionOptions,
  buildTimelineRuns,
  summarizeIssueCost,
} from "./issue-detail-utils";

type CommentReassignment = {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
};

export function useIssueDetailState() {
  const { issueId } = useParams<{ issueId: string }>();
  const { selectedCompanyId, canWrite = true } = useCompany();
  const { openPanel, closePanel, panelVisible, setPanelVisible } = usePanel();
  const { openNewIssue } = useDialog();
  const { setBreadcrumbs } = useBreadcrumbs();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { pushToast } = useToast();
  // [RBAC] 상태·우선순위·속성·첨부 등 변이는 쓰기 권한(canWrite) 필요 — 목록(Issues)과 동일 기준.
  const writeRequiredTitle = "Member, admin, or owner role required to edit work items";
  const [detailTab, setDetailTab] = useState("comments");
  const lastMarkedReadIssueIdRef = useRef<string | null>(null);

  const { data: issue, isLoading, error } = useQuery({
    queryKey: queryKeys.issues.detail(issueId!),
    queryFn: () => issuesApi.get(issueId!),
    enabled: !!issueId,
  });
  const { data: comments } = useQuery({
    queryKey: queryKeys.issues.comments(issueId!),
    queryFn: () => issuesApi.listComments(issueId!),
    enabled: !!issueId,
  });
  const { data: activity } = useQuery({
    queryKey: queryKeys.issues.activity(issueId!),
    queryFn: () => activityApi.forIssue(issueId!),
    enabled: !!issueId,
  });
  const { data: liveRuns } = useQuery({
    queryKey: queryKeys.issues.liveRuns(issueId!),
    queryFn: () => heartbeatsApi.liveRunsForIssue(issueId!),
    enabled: !!issueId,
    refetchInterval: (query) => anyRunActive(query.state.data) ? 3_000 : false,
  });
  const { data: activeRun } = useQuery({
    queryKey: queryKeys.issues.activeRun(issueId!),
    queryFn: () => heartbeatsApi.activeRunForIssue(issueId!),
    enabled: !!issueId,
    refetchInterval: (query) => query.state.data && isRunActive(query.state.data.status) ? 3_000 : false,
  });
  const hasLiveRuns = issueHasActiveRun(liveRuns, activeRun);
  const { data: linkedRuns } = useQuery({
    queryKey: queryKeys.issues.runs(issueId!),
    queryFn: () => activityApi.runsForIssue(issueId!),
    enabled: !!issueId,
    refetchInterval: (query) => hasLiveRuns || anyRunActive(query.state.data) ? 5_000 : false,
  });
  const { data: linkedApprovals } = useQuery({
    queryKey: queryKeys.issues.approvals(issueId!),
    queryFn: () => issuesApi.listApprovals(issueId!),
    enabled: !!issueId,
  });
  const { data: workProducts } = useQuery({
    queryKey: queryKeys.issues.workProducts(issueId!),
    queryFn: () => issuesApi.listWorkProducts(issueId!),
    enabled: !!issueId,
  });
  const { data: attachments } = useQuery({
    queryKey: queryKeys.issues.attachments(issueId!),
    queryFn: () => issuesApi.listAttachments(issueId!),
    enabled: !!issueId,
  });
  const sourceBreadcrumb = useMemo(
    () => readIssueDetailBreadcrumb(location.state) ?? { label: "Work", href: "/issues" },
    [location.state],
  );

  // Filter out runs already shown by the live widget to avoid duplication
  const timelineRuns = useMemo(
    () => buildTimelineRuns(linkedRuns, liveRuns, activeRun),
    [linkedRuns, liveRuns, activeRun],
  );

  // Only the Sub-items tab reads this list, so active rows load lazily when that tab opens
  // instead of pulling the full company issue list on every detail page open.
  const { data: allIssues, error: allIssuesError } = useQuery({
    queryKey: queryKeys.issues.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }),
    queryFn: () => issuesApi.list(selectedCompanyId!, { status: ACTIVE_ISSUE_STATUS_FILTER }),
    enabled: !!selectedCompanyId && detailTab === "subissues",
    placeholderData: keepPreviousData,
  });
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: session } = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
  });
  const { data: projects } = useQuery({
    queryKey: queryKeys.projects.list(selectedCompanyId!),
    queryFn: () => projectsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;
  const { orderedProjects } = useProjectOrder({ projects: projects ?? [], companyId: selectedCompanyId, userId: currentUserId });
  const agentMap = useMemo(() => buildAgentMap(agents), [agents]);
  const mentionOptions = useMemo(() => buildMentionOptions(agents, orderedProjects), [agents, orderedProjects]);
  const childIssues = useMemo(() => buildChildIssues(allIssues, issue), [allIssues, issue]);
  const commentReassignOptions = useMemo(
    () => buildCommentReassignOptions(agents, currentUserId),
    [agents, currentUserId],
  );
  const actualAssigneeValue = useMemo(() => assigneeValueFromSelection(issue ?? {}), [issue]);
  const suggestedAssigneeValue = useMemo(
    () => suggestedCommentAssigneeValue(issue ?? {}, comments, currentUserId),
    [issue, comments, currentUserId],
  );
  const commentsWithRunMeta = useMemo(
    () => buildCommentsWithRunMeta(activity, comments, linkedRuns),
    [activity, comments, linkedRuns],
  );
  const issueCostSummary = useMemo(() => summarizeIssueCost(linkedRuns), [linkedRuns]);

  const invalidateIssue = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.activity(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.runs(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.approvals(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.attachments(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.liveRuns(issueId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.activeRun(issueId!) });
    if (selectedCompanyId) {
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.list(selectedCompanyId, { status: ACTIVE_ISSUE_STATUS_FILTER }) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.listUnreadTouchedByMe(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId) });
    }
  };

  const markIssueRead = useMutation({
    mutationFn: (id: string) => issuesApi.markRead(id),
    onSuccess: () => {
      if (selectedCompanyId) {
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.listTouchedByMe(selectedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.issues.listUnreadTouchedByMe(selectedCompanyId) });
        queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(selectedCompanyId) });
      }
    },
  });
  const updateIssue = useMutation({
    mutationFn: (data: Record<string, unknown>) => issuesApi.update(issueId!, data),
    onSuccess: () => invalidateIssue(),
  });
  const addComment = useMutation({
    mutationFn: ({ body, reopen }: { body: string; reopen?: boolean }) => issuesApi.addComment(issueId!, body, reopen),
    onSuccess: () => {
      invalidateIssue();
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId!) });
    },
  });
  const addCommentAndReassign = useMutation({
    mutationFn: ({ body, reopen, reassignment }: { body: string; reopen?: boolean; reassignment: CommentReassignment }) =>
      issuesApi.update(issueId!, {
        comment: body,
        assigneeAgentId: reassignment.assigneeAgentId,
        assigneeUserId: reassignment.assigneeUserId,
        ...(reopen ? { status: "todo" } : {}),
      }),
    onSuccess: () => {
      invalidateIssue();
      queryClient.invalidateQueries({ queryKey: queryKeys.issues.comments(issueId!) });
    },
  });

  // [RBAC] 속성 패널 저장은 쓰기 권한 필요 — viewer 차단 시 토스트로 안내.
  const updateIssueProperties = (data: Record<string, unknown>) => {
    if (!canWrite) {
      pushToast({ title: writeRequiredTitle, tone: "warn" });
      return;
    }
    updateIssue.mutate(data);
  };

  useEffect(() => {
    const titleLabel = issue?.title ?? issueId ?? "Work Item";
    setBreadcrumbs([sourceBreadcrumb, { label: hasLiveRuns ? `🔵 ${titleLabel}` : titleLabel }]);
  }, [setBreadcrumbs, sourceBreadcrumb, issue, issueId, hasLiveRuns]);

  // Redirect to identifier-based URL if navigated via UUID
  useEffect(() => {
    if (issue?.identifier && issueId !== issue.identifier) {
      navigate(`/issues/${issue.identifier}`, { replace: true, state: location.state });
    }
  }, [issue, issueId, navigate, location.state]);

  useEffect(() => {
    if (!issue?.id) return;
    if (lastMarkedReadIssueIdRef.current === issue.id) return;
    lastMarkedReadIssueIdRef.current = issue.id;
    markIssueRead.mutate(issue.id);
  }, [issue?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (issue) openPanel(createElement(IssueProperties, { issue, onUpdate: updateIssueProperties }));
    return () => closePanel();
  }, [issue]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    issueId,
    canWrite,
    writeRequiredTitle,
    selectedCompanyId,
    invalidateIssue,
    panelVisible,
    setPanelVisible,
    openNewIssue,
    pushToast,
    navigate,
    location,
    detailTab,
    setDetailTab,
    issue,
    isLoading,
    error,
    comments,
    activity,
    liveRuns,
    activeRun,
    hasLiveRuns,
    linkedRuns,
    timelineRuns,
    linkedApprovals,
    workProducts,
    attachments,
    sourceBreadcrumb,
    allIssues,
    allIssuesError,
    session,
    projects,
    agentMap,
    mentionOptions,
    childIssues,
    commentReassignOptions,
    actualAssigneeValue,
    suggestedAssigneeValue,
    commentsWithRunMeta,
    issueCostSummary,
    updateIssue,
    addComment,
    addCommentAndReassign,
    updateIssueProperties,
  };
}
