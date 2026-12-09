import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useLocation } from "@/lib/router";
import { keepPreviousData, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { approvalsApi } from "../api/approvals";
import { agentsApi } from "../api/agents";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { PageTabBar } from "../components/PageTabBar";
import { Tabs } from "@/components/ui/tabs";
import { Lock, ShieldCheck } from "lucide-react";
import { ApprovalCard } from "../components/ApprovalCard";
import { PageSkeleton } from "../components/PageSkeleton";
import { CompactPagination, PAGE_SIZE, PAGE_WINDOW_KEY, pageOffset, splitFetchedPage, usePageNumber, useScrollToTopOnPageChange } from "../components/CompactPagination";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import {
  approvalDecisionMutationOptions,
  resolveApprovalDecisionTarget,
  useApprovalKeyboardTriage,
} from "../lib/approval-decision-target";
import type { Approval, ApprovalStatus } from "@paperwork/shared";

type StatusFilter = "pending" | "all";

const STATUS_GROUPS: { status: ApprovalStatus; label: { en: string; ko: string }; dot: string; to: StatusFilter }[] = [
  { status: "pending", label: { en: "Pending", ko: "대기" }, dot: "bg-amber-500 dark:bg-amber-400", to: "pending" },
  { status: "revision_requested", label: { en: "Revision", ko: "수정 요청" }, dot: "bg-blue-500 dark:bg-primary", to: "pending" },
  { status: "approved", label: { en: "Approved", ko: "승인됨" }, dot: "bg-emerald-700 dark:bg-emerald-300", to: "all" },
  { status: "rejected", label: { en: "Rejected", ko: "거절됨" }, dot: "bg-rose-500 dark:bg-rose-400", to: "all" },
  { status: "cancelled", label: { en: "Cancelled", ko: "취소됨" }, dot: "bg-muted-foreground", to: "all" },
];
const STRIP_CELL_CLASS =
  "flex h-10 min-w-0 items-center justify-center gap-2 px-3 text-[11px] transition-colors text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const STRIP_CELL_ACTIVE_CLASS =
  "bg-accent text-foreground shadow-[inset_0_-2px_0_var(--color-emerald-700)] dark:shadow-[inset_0_-2px_0_var(--color-emerald-300)]";
const STATUS_RAIL: Record<ApprovalStatus, string> = {
  pending: "border-l-amber-500 dark:border-l-amber-400",
  revision_requested: "border-l-blue-500 dark:border-l-primary",
  approved: "border-l-emerald-700 dark:border-l-emerald-300",
  rejected: "border-l-rose-500 dark:border-l-rose-400",
  cancelled: "border-l-muted-foreground",
};
const ROW_EVIDENCE_CLASS =
  "[&_pre]:whitespace-pre-wrap [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/60 [&_pre]:text-muted-foreground [&_.whitespace-pre-wrap]:font-mono";
const TAB_STATUS: Record<StatusFilter, string | undefined> = { pending: "pending", all: undefined };
const ACTIONABLE_FOLLOWUP_STATUS = "revision_requested";
const NEXT_PAGE_PREFETCH_STALE_MS = 30_000;
const newestFirst = (a: Pick<Approval, "createdAt">, b: Pick<Approval, "createdAt">) =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

export function Approvals() {
  const lang = useCompanyLanguage();
  const { selectedCompanyId, canWrite = true, canAdmin = true, currentRole } = useCompany();
  const canDecide = canAdmin && canWrite !== false;
  const { setBreadcrumbs } = useBreadcrumbs();
  const toast = useOptionalToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const pathSegment = location.pathname.split("/").pop() ?? "pending";
  const statusFilter: StatusFilter = pathSegment === "all" ? "all" : "pending";
  const [actionError, setActionError] = useState<string | null>(null);
  const t = (en: string, ko: string) => L(lang, { en, ko });
  const [page, setPage] = usePageNumber(`${selectedCompanyId ?? ""}|${statusFilter}`);
  const listRef = useRef<HTMLDivElement>(null);
  useScrollToTopOnPageChange(page, listRef);
  const rowStatus = TAB_STATUS[statusFilter];

  useEffect(() => { setBreadcrumbs([{ label: t("Approvals", "승인") }]); }, [setBreadcrumbs, lang]);

  const { data } = useQuery({
    queryKey: queryKeys.approvals.list(selectedCompanyId!),
    queryFn: () => approvalsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const { data: pageData, isLoading, isFetching, isPlaceholderData, error } = useQuery({
    queryKey: [...queryKeys.approvals.list(selectedCompanyId!, rowStatus), PAGE_WINDOW_KEY, PAGE_SIZE, page] as const,
    queryFn: () => approvalsApi.list(selectedCompanyId!, { status: rowStatus, limit: PAGE_SIZE + 1, offset: pageOffset(page) }),
    enabled: !!selectedCompanyId,
    placeholderData: keepPreviousData,
  });
  const { items: pageRows, hasMore } = useMemo(() => splitFetchedPage(pageData), [pageData]);
  const { data: revisionData } = useQuery({
    queryKey: [...queryKeys.approvals.list(selectedCompanyId!, ACTIONABLE_FOLLOWUP_STATUS), PAGE_WINDOW_KEY] as const,
    queryFn: () => approvalsApi.list(selectedCompanyId!, { status: ACTIONABLE_FOLLOWUP_STATUS, limit: PAGE_SIZE + 1 }),
    enabled: !!selectedCompanyId && statusFilter === "pending",
  });
  const { items: revisionRows } = useMemo(() => splitFetchedPage(revisionData), [revisionData]);

  useEffect(() => {
    if (pageData && !isPlaceholderData && pageRows.length === 0 && page > 1) setPage(page - 1);
  }, [pageData, isPlaceholderData, pageRows.length, page, setPage]);

  useEffect(() => {
    if (!selectedCompanyId || !hasMore || isPlaceholderData) return;
    const next = page + 1;
    void queryClient.prefetchQuery({
      queryKey: [...queryKeys.approvals.list(selectedCompanyId!, rowStatus), PAGE_WINDOW_KEY, PAGE_SIZE, next] as const,
      queryFn: () => approvalsApi.list(selectedCompanyId!, { status: rowStatus, limit: PAGE_SIZE + 1, offset: pageOffset(next) }),
      staleTime: NEXT_PAGE_PREFETCH_STALE_MS,
    });
  }, [queryClient, selectedCompanyId, rowStatus, hasMore, isPlaceholderData, page]);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });

  const invalidateApprovals = () => queryClient.invalidateQueries({ queryKey: ["approvals", selectedCompanyId!] });
  const targetIdOf = (target: Approval | string) => (typeof target === "string" ? target : target.id);
  const resolveTarget = (target: Approval | string) => resolveApprovalDecisionTarget(target, pageRows, revisionRows, data);

  const approveMutation = useMutation(approvalDecisionMutationOptions<Approval | string>({
    queryClient, companyId: selectedCompanyId, nextStatus: "approved",
    getId: targetIdOf, resolveTarget, run: (target) => approvalsApi.approve(target),
    errorFallback: t("Failed to approve", "승인하지 못했습니다."),
    errorTitle: t("Approval failed", "승인에 실패했습니다"),
    successTitle: t("Approval confirmed", "승인이 완료되었습니다"),
    onErrorState: setActionError, pushToast: toast?.pushToast,
    onDone: (_res, target) => { invalidateApprovals(); navigate(`/approvals/${targetIdOf(target)}?resolved=approved`); },
  }));

  const rejectMutation = useMutation(approvalDecisionMutationOptions<Approval | string>({
    queryClient, companyId: selectedCompanyId, nextStatus: "rejected",
    getId: targetIdOf, resolveTarget, run: (target) => approvalsApi.reject(target),
    errorFallback: t("Failed to reject", "거절하지 못했습니다."),
    errorTitle: t("Rejection failed", "거절에 실패했습니다"),
    successTitle: t("Approval rejected", "승인을 거절했습니다"),
    onErrorState: setActionError, pushToast: toast?.pushToast,
    onDone: () => { invalidateApprovals(); },
  }));

  const rows = useMemo(() => [...pageRows].sort(newestFirst), [pageRows]);
  const revisionQueue = useMemo(() => (statusFilter === "pending" ? [...revisionRows].sort(newestFirst) : []), [statusFilter, revisionRows]);
  const visibleApprovals = useMemo(() => [...revisionQueue, ...rows], [revisionQueue, rows]);

  const { selectedId } = useApprovalKeyboardTriage({
    approvals: visibleApprovals, listRef, canWrite: canDecide,
    isBusy: approveMutation.isPending || rejectMutation.isPending,
    resetKey: `${selectedCompanyId ?? ""}|${statusFilter}|${page}`,
    onOpen: (approval) => navigate(`/approvals/${approval.id}`),
    onApprove: (approval) => approveMutation.mutate(approval),
    onReject: (approval) => rejectMutation.mutate(approval),
  });

  const statusCounts = (data ?? []).reduce<Record<ApprovalStatus, number>>(
    (acc, a) => { acc[a.status as ApprovalStatus] = (acc[a.status as ApprovalStatus] ?? 0) + 1; return acc; },
    { pending: 0, revision_requested: 0, approved: 0, rejected: 0, cancelled: 0 },
  );
  const pendingCount = statusCounts.pending + statusCounts.revision_requested;
  const requestAgent = (approval: Approval) =>
    approval.requestedByAgentId ? (agents ?? []).find((a) => a.id === approval.requestedByAgentId) ?? null : null;

  const renderRow = (approval: Approval) => (
    <div
      key={approval.id}
      data-approval-row={approval.id}
      data-pw-selected={selectedId === approval.id ? "true" : undefined}
      title={!canDecide && (approval.status === "pending" || approval.status === "revision_requested")
        ? t("Admin or owner role required to approve, reject, or request revision", "승인, 거절 또는 수정 요청은 관리자 이상 권한이 필요합니다.")
        : undefined}
      className={cn(
        "border-l-2 bg-card px-3 py-2 transition-colors hover:bg-accent/50",
        "data-[pw-selected=true]:bg-accent/70 data-[pw-selected=true]:ring-1 data-[pw-selected=true]:ring-inset data-[pw-selected=true]:ring-ring/45",
        "[&>div]:rounded-none [&>div]:border-0 [&>div]:bg-transparent [&>div]:p-0 [&>div]:shadow-none",
        STATUS_RAIL[approval.status as ApprovalStatus] ?? "border-l-muted-foreground",
      )}
    >
      <ApprovalCard
        approval={approval}
        requesterAgent={requestAgent(approval)}
        onApprove={() => { if (canDecide) approveMutation.mutate(approval); }}
        onReject={() => { if (canDecide) rejectMutation.mutate(approval); }}
        detailLink={`/approvals/${approval.id}`}
        isPending={!canDecide || approveMutation.isPending || rejectMutation.isPending}
      />
    </div>
  );

  if (!selectedCompanyId) return <p className="text-sm text-muted-foreground">{t("Select a company first.", "먼저 회사를 선택하세요.")}</p>;
  if (isLoading) return <PageSkeleton variant="approvals" />;

  return (
    <div className="space-y-2 tabular-nums">
      <div className="grid w-full grid-cols-2 divide-x divide-border/80 overflow-hidden rounded-xl border border-border bg-card shadow-xs sm:grid-cols-3 xl:grid-cols-6" role="group" aria-label={t("Approvals by status", "상태별 승인")}>
        {STATUS_GROUPS.map((group) => {
          const active = group.to === statusFilter;
          return (
            <button
              key={group.status} type="button" aria-pressed={active} disabled={isLoading}
              title={t(`Show ${group.label.en.toLowerCase()} approvals`, `${group.label.ko} 승인 보기`)}
              onClick={() => navigate(`/approvals/${group.to}`)}
              className={cn(STRIP_CELL_CLASS, active && STRIP_CELL_ACTIVE_CLASS)}
            >
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${group.dot}`} />
              <span className="truncate uppercase tracking-wide">{L(lang, group.label)}</span>
              <b className="ml-1 font-semibold text-foreground">{data ? statusCounts[group.status] : "—"}</b>
            </button>
          );
        })}
        <div className={cn(STRIP_CELL_CLASS, "cursor-default")}>
          <span className="truncate uppercase tracking-wide">{t("Queue", "대기열")}</span>
          <b className="ml-1 text-amber-600 dark:text-amber-400">{data ? pendingCount : "—"}</b>
        </div>
      </div>

      <div className="cockpit-toolbar h-auto min-h-10 flex-wrap gap-2 rounded-xl border border-border bg-muted/50 p-2">
        <Tabs value={statusFilter} onValueChange={(v) => navigate(`/approvals/${v}`)}>
          <PageTabBar items={[
            { value: "pending", label: <>{t("Pending", "대기 중")}{pendingCount > 0 && (
              <span className="ml-1.5 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-amber-700 dark:bg-amber-400/15 dark:text-amber-400">
                {pendingCount}
              </span>
            )}</> },
            { value: "all", label: t("All", "전체") },
          ]} />
        </Tabs>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!canDecide && (
            <span
              className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/15 dark:text-amber-200"
              title={t("Admin or owner role required to approve, reject, or request revision", "승인, 거절 또는 수정 요청은 관리자 이상 권한이 필요합니다.")}
            >
              <Lock aria-hidden="true" className="size-3 shrink-0" />
              {t(`Read-only${currentRole ? ` (${currentRole})` : ""}`, `읽기 전용${currentRole ? ` (${currentRole})` : ""}`)}
            </span>
          )}
          <span className="text-[10px] uppercase text-muted-foreground">{t("Shown", "표시")}</span>
          <b className="font-mono text-sm font-semibold leading-none text-foreground">{rows.length + revisionQueue.length}</b>
        </div>
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      {actionError && <p role="alert" className="text-sm text-destructive">{actionError}</p>}

      <CompactPagination
        page={page} count={rows.length} hasMore={hasMore} loading={isFetching} onPageChange={setPage}
        className="rounded-xl border-border bg-muted/50 text-foreground [&_button]:text-muted-foreground [&_button:hover]:bg-accent [&_button:hover]:text-foreground [&_span]:text-muted-foreground [&_b]:text-foreground [&_svg]:text-primary"
        labels={{ list: t("Approvals pagination", "승인 목록 페이징"), prev: t("Prev", "이전"), next: t("Next", "다음"), page: t("Page", "페이지"), showing: t("Showing", "표시"), loading: t("Loading…", "불러오는 중…") }}
      />

      {rows.length === 0 && revisionQueue.length === 0 && !isFetching && (
        <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-card py-14 text-center shadow-xs">
          <ShieldCheck aria-hidden="true" className="mb-3 size-7 text-emerald-700 dark:text-emerald-300" />
          <p className="text-xs text-pretty text-muted-foreground">
            {statusFilter === "pending" ? t("No pending approvals.", "대기 중인 승인이 없습니다.") : t("No approvals yet.", "아직 승인 요청이 없습니다.")}
          </p>
        </div>
      )}

      {(rows.length > 0 || revisionQueue.length > 0) && (
        <div
          ref={listRef} aria-busy={isFetching}
          className={cn("divide-y divide-border/75 overflow-hidden rounded-xl border border-border bg-card shadow-xs transition-opacity", ROW_EVIDENCE_CLASS, isFetching && "opacity-70")}
        >
          {revisionQueue.length > 0 && (
            <section aria-label={t("Revision requested", "수정 요청")}>
              <header className="flex items-center gap-2 bg-muted/50 px-3 py-1.5 text-[11px] uppercase tracking-wide text-muted-foreground">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-blue-500 dark:bg-primary" />
                <span className="truncate">{t("Revision requested", "수정 요청")}</span>
                <b className="ml-1 font-mono text-primary">{revisionQueue.length}{(revisionData?.length ?? 0) > PAGE_SIZE && "+"}</b>
                <span className="ml-auto normal-case tracking-normal">{t("Still actionable · resubmission pending", "여전히 승인/거절 가능 · 재제출 대기")}</span>
              </header>
              <div className="divide-y divide-border/75">{revisionQueue.map(renderRow)}</div>
            </section>
          )}
          {rows.length > 0 && <div className="divide-y divide-border/75">{rows.map(renderRow)}</div>}
        </div>
      )}
    </div>
  );
}
