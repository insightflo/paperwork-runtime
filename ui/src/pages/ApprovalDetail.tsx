import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { Identity } from "../components/Identity";
import { approvalLabel, typeIcon, defaultTypeIcon, ApprovalPayloadRenderer } from "../components/ApprovalPayload";
import { PageSkeleton } from "../components/PageSkeleton";
import { Button } from "@/components/ui/button";
import { ApprovalComments } from "../components/ApprovalComments";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { humanLabel } from "../lib/humanLabels";
import { CheckCircle2, ChevronRight } from "lucide-react";
import { HumanReviewPacket } from "../components/HumanReviewPacket";
import { approvalHumanReview } from "../lib/humanReview";
import { approvalDecisionMutationOptions, canApproveApproval, isApprovalActionable, resolveApprovalDecisionTarget } from "../lib/approval-decision-target";
import { cn } from "@/lib/utils";
import type { ApprovalStatus } from "@paperwork/shared";

const HAIRLINE_CARD = "tactile-card min-w-0 rounded-[12px] border-border bg-card";
const HAIRLINE_DESCENDANTS =
  "[&_.border.rounded-lg]:rounded-[12px] [&_.border.rounded-lg]:border-border [&_.border.rounded-lg]:bg-card [&_.rounded-md.border.p-3]:border-border [&_pre]:whitespace-pre-wrap [&_pre]:font-mono";
const STATUS_PILL: Record<string, string> = {
  pending: "border-amber-600/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-300",
  approved: "border-emerald-600/30 bg-emerald-600/10 text-emerald-700 dark:border-emerald-400/35 dark:bg-emerald-400/10 dark:text-emerald-300",
  rejected: "border-rose-600/35 bg-rose-500/10 text-rose-700 dark:border-rose-400/40 dark:bg-rose-400/10 dark:text-rose-300",
  revision_requested: "border-amber-600/35 bg-amber-500/10 text-amber-700 dark:border-amber-400/40 dark:bg-amber-400/10 dark:text-amber-300",
};
const STATUS_DOT: Record<string, string> = {
  pending: "bg-amber-500 dark:bg-amber-400", approved: "bg-emerald-500 dark:bg-emerald-400",
  rejected: "bg-rose-500 dark:bg-rose-400", revision_requested: "bg-amber-500 dark:bg-amber-400",
};
const CTA_PRIMARY = "h-7 bg-cyan-600 px-2.5 text-xs text-white hover:bg-cyan-500 dark:bg-cyan-500 dark:text-cyan-950 dark:hover:bg-cyan-400";
const CTA_GHOST = "h-7 border-border bg-card px-2.5 text-xs text-foreground hover:border-[var(--pw-cobalt)]/40 hover:bg-accent";
const CTA_DANGER = "h-7 border-rose-600/35 bg-rose-500/10 px-2.5 text-xs text-rose-700 hover:bg-rose-500/15 hover:text-rose-800 dark:border-rose-400/45 dark:bg-rose-400/10 dark:text-rose-300 dark:hover:bg-rose-400/20";

function StripFact({ label, value, dot }: { label: string; value: string; dot?: string }) {
  return (
    <span className="cockpit-cell min-w-0 flex-1">
      {dot && <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dot)} />}
      <span className="truncate uppercase tracking-wide">{label}</span>
      <b className="truncate font-mono normal-case tracking-normal" title={value}>{value}</b>
    </span>
  );
}

const formatDateTime = (value: Date | null) => (value ? value.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");

export function ApprovalDetail() {
  const lang = useCompanyLanguage();
  const { approvalId } = useParams<{ approvalId: string }>();
  const { selectedCompanyId, setSelectedCompanyId, canWrite = true, canAdmin = true } = useCompany();
  const canDecide = canAdmin && canWrite !== false;
  const { setBreadcrumbs } = useBreadcrumbs();
  const toast = useOptionalToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [commentBody, setCommentBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [showRawPayload, setShowRawPayload] = useState(false);
  const t = (en: string, ko: string) => L(lang, { en, ko });

  const { data: approval, isLoading } = useQuery({
    queryKey: queryKeys.approvals.detail(approvalId!), queryFn: () => approvalsApi.get(approvalId!), enabled: !!approvalId,
  });
  const resolvedCompanyId = approval?.companyId ?? selectedCompanyId;
  const adminRequiredTitle = t("Admin or owner role required to decide approvals", "승인 결정은 관리자 이상 권한이 필요합니다.");

  const { data: comments } = useQuery({
    queryKey: queryKeys.approvals.comments(approvalId!), queryFn: () => approvalsApi.listComments(approvalId!), enabled: !!approvalId,
  });
  const { data: linkedIssues } = useQuery({
    queryKey: queryKeys.approvals.issues(approvalId!), queryFn: () => approvalsApi.listIssues(approvalId!), enabled: !!approvalId,
  });
  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(resolvedCompanyId ?? ""), queryFn: () => agentsApi.list(resolvedCompanyId ?? ""), enabled: !!resolvedCompanyId,
  });

  useEffect(() => {
    if (approval?.companyId && approval.companyId !== selectedCompanyId) setSelectedCompanyId(approval.companyId, { source: "route_sync" });
  }, [approval?.companyId, selectedCompanyId, setSelectedCompanyId]);

  const agentNameById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a.name])), [agents]);

  useEffect(() => {
    setBreadcrumbs([
      { label: t("Approvals", "승인"), href: "/approvals" },
      { label: approval?.id?.slice(0, 8) ?? approvalId ?? t("Approval", "승인 요청") },
    ]);
  }, [setBreadcrumbs, approval, approvalId, lang]);

  const refresh = () => {
    if (!approvalId) return;
    queryClient.invalidateQueries({ queryKey: queryKeys.approvals.detail(approvalId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.approvals.comments(approvalId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.approvals.issues(approvalId) });
    if (approval?.companyId) {
      queryClient.invalidateQueries({ queryKey: ["approvals", approval.companyId] });
      queryClient.invalidateQueries({ queryKey: queryKeys.agents.list(approval.companyId) });
    }
  };

  const decisionOpts = (
    run: (target: ReturnType<typeof resolveApprovalDecisionTarget>) => Promise<NonNullable<typeof approval>>,
    nextStatus: ApprovalStatus, errorFallback: string, successTitle: string, after?: () => void,
  ) => approvalDecisionMutationOptions({
    queryClient, companyId: resolvedCompanyId, nextStatus,
    getId: () => approval?.id ?? approvalId,
    resolveTarget: () => resolveApprovalDecisionTarget(approval ?? approvalId),
    run, errorFallback, successTitle, onErrorState: setError, pushToast: toast?.pushToast,
    onDone: () => { refresh(); after?.(); },
  });

  const approveMutation = useMutation(decisionOpts((target) => approvalsApi.approve(target), "approved", t("Failed to approve", "승인하지 못했습니다."), t("Approval confirmed", "승인이 완료되었습니다"), () => navigate(`/approvals/${approvalId}?resolved=approved`, { replace: true })));
  const rejectMutation = useMutation(decisionOpts((target) => approvalsApi.reject(target), "rejected", t("Failed to reject", "거절하지 못했습니다."), t("Approval rejected", "승인을 거절했습니다")));
  const revisionMutation = useMutation(decisionOpts((target) => approvalsApi.requestRevision(target), "revision_requested", t("Revision request failed", "수정 요청을 보내지 못했습니다."), t("Revision requested", "수정 요청을 보냈습니다")));
  const resubmitMutation = useMutation(decisionOpts((target) => approvalsApi.resubmit(target), "pending", t("Resubmit failed", "재제출하지 못했습니다."), t("Marked as resubmitted", "재제출로 표시했습니다")));
  const addCommentMutation = useMutation({
    mutationFn: () => approvalsApi.addComment(approvalId!, commentBody.trim()),
    onSuccess: () => { setCommentBody(""); setError(null); refresh(); },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : t("Comment failed", "댓글을 게시하지 못했습니다.");
      setError(msg); toast?.pushToast({ title: t("Comment failed", "댓글을 게시하지 못했습니다."), body: msg, tone: "error" });
    },
  });
  const deleteAgentMutation = useMutation({
    mutationFn: (agentId: string) => agentsApi.remove(agentId),
    onSuccess: () => { setError(null); refresh(); navigate("/approvals"); },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : t("Delete failed", "삭제하지 못했습니다.");
      setError(msg); toast?.pushToast({ title: t("Delete failed", "삭제하지 못했습니다."), body: msg, tone: "error" });
    },
  });

  if (isLoading) return <PageSkeleton variant="detail" />;
  if (!approval) return <p role="alert" className="text-sm text-muted-foreground">{t("Approval not found.", "승인 요청을 찾을 수 없습니다.")}</p>;

  const payload = approval.payload as Record<string, unknown>;
  const reviewPacket = approvalHumanReview(approval);
  const linkedAgentId = typeof payload.agentId === "string" ? payload.agentId : null;
  const isActionable = isApprovalActionable(approval);
  const isBudgetApproval = approval.type === "budget_override_required";
  const canApprove = canApproveApproval(approval);
  const TypeIcon = typeIcon[approval.type] ?? defaultTypeIcon;
  const showApprovedBanner = searchParams.get("resolved") === "approved" && approval.status === "approved";
  const primaryLinkedIssue = linkedIssues?.[0] ?? null;
  const resolvedCta = primaryLinkedIssue
    ? { label: (linkedIssues?.length ?? 0) > 1 ? t("Review linked work items", "연관 업무 검토") : t("Review linked work item", "연관 업무 검토"), to: `/issues/${primaryLinkedIssue.identifier ?? primaryLinkedIssue.id}` }
    : linkedAgentId
      ? { label: t("Open hired agent", "고용된 에이전트 열기"), to: `/agents/${linkedAgentId}` }
      : { label: t("Back to approvals", "승인 목록으로"), to: "/approvals" };

  return (
    <div className={cn("mx-auto w-full max-w-[1120px] space-y-3 tabular-nums", HAIRLINE_DESCENDANTS)}>
      {showApprovedBanner && (
        <div aria-live="polite" className="flex items-center justify-between gap-3 rounded-[12px] border border-emerald-600/30 bg-emerald-600/10 px-4 py-2.5 dark:border-emerald-400/35 dark:bg-emerald-400/10">
          <div className="flex min-w-0 items-start gap-2">
            <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{t("Approval confirmed", "승인이 확정되었습니다")}</p>
              <p className="text-xs text-pretty text-muted-foreground">
                {approval.type === "workflow_replacement"
                  ? t("Replacement approved. Actual creation and execution require a separate request and rechecking current conditions.", "교체 요청을 승인했습니다. 실제 생성·실행은 별도 요청과 현재 조건 재검사를 거칩니다.")
                  : t("Requesting agent was notified to review this approval and linked work items.", "요청한 에이전트에게 승인 결과와 연관 업무를 확인하도록 알렸습니다.")}
              </p>
            </div>
          </div>
          <Button type="button" size="sm" variant="outline" className={CTA_GHOST} onClick={() => navigate(resolvedCta.to)}>{resolvedCta.label}</Button>
        </div>
      )}
      <div className="cockpit-strip tactile-card w-full gap-0 border-border bg-card" role="group" aria-label={t("Approval summary", "승인 요약")}>
        <StripFact label={t("Status", "상태")} value={humanLabel(lang, "approvalStatus", approval.status).label} dot={STATUS_DOT[approval.status] ?? "bg-muted-foreground"} />
        <StripFact label={t("Requested by", "요청")} value={approval.requestedByAgentId ? agentNameById.get(approval.requestedByAgentId) ?? approval.requestedByAgentId.slice(0, 8) : L(lang, approval.requestedByPluginId ? { en: "Plugin", ko: "플러그인" } : { en: "Board", ko: "보드" })} />
        <StripFact label={t("Type", "유형")} value={approval.type} />
        <StripFact label={t("Linked work", "연관 업무")} value={String(linkedIssues?.length ?? 0)} />
        <StripFact label={t("Decided", "결정")} value={formatDateTime(approval.decidedAt)} />
      </div>

      <div className="cockpit-toolbar tactile-card h-10 w-full rounded-[12px] border-border bg-card pl-2 pr-1.5">
        <TypeIcon aria-hidden="true" className="size-4 shrink-0 text-[var(--pw-cobalt)]" />
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{approvalLabel(approval.type, approval.payload as Record<string, unknown> | null, lang)}</h2>
          <span className="min-w-0 shrink-0 truncate font-mono text-[11px] text-muted-foreground">{approval.id}</span>
        </div>
        <span aria-live="polite" title={approval.status} className={cn("inline-flex h-6 shrink-0 items-center rounded-full border px-2 text-[11px] font-semibold uppercase", STATUS_PILL[approval.status] ?? "border-border bg-muted text-muted-foreground")}>
          {humanLabel(lang, "approvalStatus", approval.status).label}
        </span>
      </div>

      <div className={cn(HAIRLINE_CARD, "space-y-3 p-4")}>
        <div className="space-y-1 text-sm [&_section]:rounded-md [&_section.border-border]:border-border/80 [&_section.border-border]:bg-card/60">
          {approval.requestedByAgentId && (
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t("Requested by", "요청")}</span>
              <Identity name={agentNameById.get(approval.requestedByAgentId) ?? approval.requestedByAgentId.slice(0, 8)} size="sm" />
            </div>
          )}
          <ApprovalPayloadRenderer type={approval.type} payload={payload} />
          <HumanReviewPacket packet={reviewPacket} />
          <button
            type="button" aria-expanded={showRawPayload}
            className="mt-2 flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setShowRawPayload((v) => !v)}
          >
            <ChevronRight aria-hidden="true" className={`size-3 transition-transform ${showRawPayload ? "rotate-90" : ""}`} />
            {t("See full request", "전체 요청 보기")}
          </button>
          {showRawPayload && (
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-3 font-mono text-xs text-foreground">{JSON.stringify(payload, null, 2)}</pre>
          )}
          {approval.decisionNote && (
            <p className="whitespace-pre-wrap text-xs text-muted-foreground">{t("Decision note:", "결정 메모:")} {approval.decisionNote}</p>
          )}
        </div>
        {error && <p role="alert" className="whitespace-pre-wrap font-mono text-xs text-rose-600 dark:text-rose-400">{error}</p>}
        {linkedIssues && linkedIssues.length > 0 && (
          <div className="border-t border-border pt-3">
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{t("Linked Work Items", "연관 업무")}</p>
            <div className="divide-y divide-border rounded-md border border-border bg-muted/40">
              {linkedIssues.map((issue) => (
                <Link key={issue.id} to={`/issues/${issue.identifier ?? issue.id}`} className="flex items-center gap-2 px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-accent">
                  <span className="shrink-0 font-mono text-muted-foreground">{issue.identifier ?? issue.id.slice(0, 8)}</span>
                  <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                </Link>
              ))}
            </div>
            <p className="mt-2 text-[11px] text-pretty text-muted-foreground">
              {t("Linked work items remain open until the requesting agent follows up and closes them.", "연관 업무는 요청한 에이전트가 후속 작업을 수행하고 종결할 때까지 열린 상태로 유지됩니다.")}
            </p>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {isActionable && !isBudgetApproval && (
            <>
              <Button type="button" size="sm" className={CTA_PRIMARY} onClick={() => approveMutation.mutate()} disabled={!canDecide || approveMutation.isPending || !canApprove}
                title={!canDecide ? adminRequiredTitle : !reviewPacket ? t("Review information and source locations are required before approval.", "판단 정보와 원본 위치를 보완해야 승인할 수 있습니다.") : undefined}>
                {t("Approve", "승인")}
              </Button>
              <Button type="button" variant="outline" size="sm" className={CTA_DANGER} onClick={() => rejectMutation.mutate()} disabled={!canDecide || rejectMutation.isPending} title={!canDecide ? adminRequiredTitle : undefined}>
                {t("Reject", "거절")}
              </Button>
            </>
          )}
          {isBudgetApproval && approval.status === "pending" && (
            <p className="text-sm text-muted-foreground">
              {t("Resolve this budget stop from the budget controls on", "예산 정지는 다음 페이지의 예산 설정에서 해결하세요:")} <Link to="/costs" className="underline underline-offset-2">/costs</Link>.
            </p>
          )}
          {approval.status === "pending" && (
            <Button type="button" size="sm" variant="outline" className={CTA_GHOST} onClick={() => revisionMutation.mutate()} disabled={!canDecide || revisionMutation.isPending} title={!canDecide ? adminRequiredTitle : undefined}>
              {t("Request revision", "수정 요청")}
            </Button>
          )}
          {approval.status === "revision_requested" && (
            <Button type="button" size="sm" variant="outline" className={CTA_GHOST} onClick={() => resubmitMutation.mutate()} disabled={!canDecide || resubmitMutation.isPending} title={!canDecide ? adminRequiredTitle : undefined}>
              {t("Mark resubmitted", "재제출로 표시")}
            </Button>
          )}
          {approval.status === "rejected" && approval.type === "hire_agent" && linkedAgentId && (
            <Button type="button" size="sm" variant="outline" className={CTA_DANGER}
              onClick={() => {
                if (!canDecide) return;
                if (!window.confirm(t("Delete this disapproved agent? This cannot be undone.", "거절된 에이전트를 삭제하시겠습니까? 이 작업은 되돌릴 수 없습니다."))) return;
                deleteAgentMutation.mutate(linkedAgentId);
              }}
              disabled={!canDecide || deleteAgentMutation.isPending} title={!canDecide ? adminRequiredTitle : undefined}>
              {t("Delete disapproved agent", "거절된 에이전트 삭제")}
            </Button>
          )}
        </div>
      </div>

      <div onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing && e.target instanceof HTMLTextAreaElement && commentBody.trim() && !addCommentMutation.isPending) {
          e.preventDefault(); addCommentMutation.mutate();
        }
      }}>
        <ApprovalComments comments={comments ?? []} agentNameById={agentNameById} commentBody={commentBody} setCommentBody={setCommentBody} isPending={addCommentMutation.isPending} onPost={() => addCommentMutation.mutate()} />
      </div>
    </div>
  );
}
