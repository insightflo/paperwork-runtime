import { useEffect, useRef, useState } from "react";
import { Link } from "../lib/router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, RefreshCw, Search, UserRoundCheck, X } from "lucide-react";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import type { HumanOperatorRequestStateV1 } from "@paperwork/shared/types/human-operator-request-state";
import { missionsApi, type MissionHumanOperatorRequest } from "../api/missions";
import { operatorDecisionsApi, type ResolveOperatorDecisionInput } from "../api/operator-decisions";
import { ExternalAutomationApprovals } from "../components/ExternalAutomationApprovals";
import { EmptyState } from "../components/EmptyState";
import { OperatorDecisionCard } from "../components/OperatorDecisionCard";
import { CardHumanSummary } from "../components/CardHumanSummary";
import { hasCompactOperatorSummary, hasCompactSymptom } from "../components/HumanReviewPacket";
import { PageSkeleton } from "../components/PageSkeleton";
import { StatusBadge } from "../components/StatusBadge";
import { Button } from "../components/ui/button";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useOptionalToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { ATTENTION_LABELS, ATTENTION_TONE, buildOperatorSections, continuationStatusLabel, displayedCountLabel, formatRequestTime, matchesOperatorSearch, missionLink, missionStatusNoticeLabel, requestStateLabel } from "../lib/human-operator-labels";
import { selectHumanOperatorSurface, type HumanOperatorRequestStateProblem, type HumanOperatorScope, type HumanOperatorSurfaceSection } from "../lib/human-operator-surface";

/* ── Cockpit vocabulary (shared with Work/Issues/Approvals): 1-row strip, 40px toolbar, hairline rows, semantic pills.
 * Every data-* hook and label string below is a test/audit contract. */
const HAIRLINE_ROW = "rounded-xl border border-border bg-card text-card-foreground shadow-sm transition-colors hover:bg-muted";
const PILL_CLASS = "inline-flex h-5 shrink-0 items-center rounded-full px-2 text-[10px] font-semibold uppercase tracking-wide";
const BADGE_PILL = cn(PILL_CLASS, "border border-border bg-muted text-muted-foreground");
const EVIDENCE_TEXT = "whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground";
const TAB_CLASS =
  "h-6 cursor-pointer rounded px-2 text-xs whitespace-nowrap transition-colors text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-[inset_0_0_0_1px_rgba(15,23,42,0.1)]";

function AttentionPill({ value }: { value: "needed" | "none" | "unknown" }) {
  const lang = useCompanyLanguage();
  return <span data-human-operator-attention={value} className={cn(PILL_CLASS, ATTENTION_TONE[value])}>{L(lang, ATTENTION_LABELS[value])}</span>;
}

function RequestDecisionState({ state }: { state: HumanOperatorRequestStateV1 }) {
  const lang = useCompanyLanguage();
  if (state.identity !== "exact" || !state.decision) return null;
  const decision = state.decision;
  const result = decision.result;
  const continuation = state.continuation;
  return (
    <section aria-live="polite" data-human-operator-request-state={decision.status} className="mt-2 space-y-1.5 border-t border-border pt-2 text-xs">
      <dl className="grid gap-x-3 gap-y-0.5 sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">{L(lang, { en: "Owner action issue", ko: "조치 소유 이슈" })}</dt>
        <dd data-owner-action-issue-id className={EVIDENCE_TEXT}>{state.ownerActionIssueId}</dd>
        <dt className="text-muted-foreground">{L(lang, { en: "Source/navigation issue", ko: "원천·탐색 이슈" })}</dt>
        <dd data-source-issue-id className={EVIDENCE_TEXT}>{state.sourceIssueId ?? L(lang, { en: "None recorded", ko: "기록된 원천 이슈 없음" })}</dd>
      </dl>
      {decision.status === "resolved" && result && (
        <div data-human-operator-decision-result className={EVIDENCE_TEXT}>
          <p><span className="font-semibold text-foreground">{L(lang, { en: "Selected result", ko: "선택 결과" })}:</span> {result.actionId} · {result.outcome}</p>
          {result.selectedOptionIds.length > 0 && <p>{L(lang, { en: "Selected options", ko: "선택 항목" })}: {result.selectedOptionIds.join(", ")}</p>}
          {result.comment && <p>{L(lang, { en: "Recorded comment", ko: "기록된 메모" })}: {result.comment}</p>}
        </div>
      )}
      {decision.status === "cancelled" && <p className="text-muted-foreground">{L(lang, { en: "This decision was cancelled.", ko: "이 결정은 취소되었습니다." })}</p>}
      {decision.status !== "pending" && (
        <div data-human-operator-continuation className="space-y-0.5">
          <p className="font-semibold text-foreground">{L(lang, { en: "Native follow-up state", ko: "후속 실행 상태" })}</p>
          {!continuation
            ? <p className={EVIDENCE_TEXT}>{decision.continuationMode === "none" ? L(lang, { en: "No automatic follow-up is expected.", ko: "자동 후속 실행 대상이 아닙니다." }) : L(lang, { en: "Follow-up evidence needs review.", ko: "후속 실행 증거 확인 필요" })}</p>
            : <div className={EVIDENCE_TEXT}>
              <p>{continuationStatusLabel(lang, continuation.effectiveStatus)} · {continuation.state}</p>
              <p>{L(lang, { en: "Attempts", ko: "시도" })}: {continuation.attemptCount}/{continuation.maxAttempts} · {L(lang, { en: "Manual retries", ko: "수동 재시도" })}: {continuation.manualRetryCount}/{continuation.maxManualRetries}</p>
              {continuation.errorCode && <p className="text-rose-700 dark:text-rose-300">{L(lang, { en: "Error code", ko: "오류 코드" })}: {continuation.errorCode}</p>}
              {continuation.retryHint && <p>{L(lang, { en: "Read-only diagnostic hint", ko: "읽기 전용 진단 참고" })}: {continuation.retryHint}</p>}
              {continuation.state === "accepted" && <p className="text-muted-foreground">{L(lang, { en: "Accepted delivery does not mean the mission or owner work is complete.", ko: "실행 접수는 미션 완료나 오너 작업 소비를 뜻하지 않습니다." })}</p>}
            </div>}
        </div>
      )}
    </section>
  );
}

function HumanOperatorRow({ request, card, requestState, requestStateProblem, scope, onResolve }: {
  request: MissionHumanOperatorRequest; card: OperatorDecisionView | null; requestState: HumanOperatorRequestStateV1 | null;
  requestStateProblem: HumanOperatorRequestStateProblem | null; scope: HumanOperatorScope;
  onResolve: (decisionId: string, input: ResolveOperatorDecisionInput) => Promise<unknown>;
}) {
  const lang = useCompanyLanguage();
  const cardStatusBadge = requestStateLabel(lang, requestState, requestStateProblem, !!card);
  // [사람 카드 목록 소음 정리 08:15] 신형 축소 요약(Stage 2) 또는 신형 카드(symptom)가 붙은 행은
  // 본문에 이미 축소 정보가 있으므로 '쉬운 해석 (AI)' 패널을 이중으로 노출하지 않는다(데이터·감사 기록은 무삭제).
  const compactRow = hasCompactSymptom(card?.definition.humanReview) || hasCompactOperatorSummary(request.summary);
  const evidenceHeading = L(lang, { en: "Historical request evidence · not a current instruction", ko: "과거 요청 증거 · 현재 지시가 아닙니다" });
  // 초보자 해석(표시 전용 — 원문 유지, 실패·부재 시 자동 숨김). 재해석은 board 전용 라우트.
  const summaryPanel = !compactRow ? (
    <CardHumanSummary
      approvalId={request.id}
      companyId={request.companyId}
      summary={request.humanSummary ?? null}
      retranslate={(id, body) => missionsApi.retranslateHumanOperatorRequestSummary(request.companyId, id, body)}
      fetchCurrent={async (id) => {
        const rows = await missionsApi.listHumanOperatorRequests(request.companyId);
        return rows.find((row) => row.id === id)?.humanSummary ?? null;
      }}
    />
  ) : null;
  const requestReasons = (<>
    {requestState && requestState.identity !== "exact" && requestState.reasonCode && (
      <p data-human-operator-request-reason className={cn(EVIDENCE_TEXT, "text-muted-foreground")}>{L(lang, { en: "Reason", ko: "사유 코드" })}: {requestState.reasonCode}</p>
    )}
    {requestStateProblem && <p data-human-operator-request-reason className={cn(EVIDENCE_TEXT, "text-muted-foreground")}>{L(lang, { en: "Request state is shown as unknown.", ko: "요청 상태를 미확인으로 표시했습니다." })}</p>}
  </>);
  const evidenceBody = (<>
    <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">{evidenceHeading}</p>
    <p className="whitespace-pre-line font-mono text-xs leading-relaxed text-muted-foreground">{request.summary}</p>
    {summaryPanel}
    {requestReasons}
  </>);

  // 상태 A — 대기 중 요청 + 선택 카드 연결: 선택 카드(OperatorDecisionCard) 1장만 펼쳐 노출하고
  // '과거 요청 증거' 블록(원문 요약·메타데이터·미션 링크)은 같은 카드 안 기본 접힘 details 로 보존한다.
  if (card) {
    return (
      <li data-human-operator-lifecycle={scope.lifecycle} className={cn(HAIRLINE_ROW, "p-2 [&>article]:rounded-md [&>article]:border-0 [&>article]:bg-transparent [&>article]:p-0")}>
        <details data-human-operator-evidence-fold className="mb-1.5 border-b border-border pb-1.5 text-xs">
          <summary className="flex min-w-0 cursor-pointer flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span data-human-input-card-badge className={BADGE_PILL}>{cardStatusBadge}</span>
            <span>{L(lang, { en: "Show request evidence", ko: "과거 요청 증거 보기" })}</span>
            <span className="font-mono tabular-nums">{formatRequestTime(request.timestamp)}</span>
          </summary>
          <div className="mt-2 space-y-1.5">
            {/* details 안 첫 번째 a[href] 가 missionLink(request)여야 기존 링크 계약이 유지된다. */}
            <Link to={missionLink(request)} className="inline-flex items-center gap-1 text-xs font-medium text-[var(--pw-cobalt)] underline">
              {L(lang, { en: "Open mission", ko: "미션 열기" })}<ExternalLink className="h-3 w-3" />
            </Link>
            <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{request.title}</h2>
            {evidenceBody}
            {requestState?.identity === "exact" && requestStateProblem === null && <RequestDecisionState state={requestState} />}
          </div>
        </details>
        <OperatorDecisionCard decision={card} onResolve={onResolve} />
      </li>
    );
  }

  // 상태 B — 해소(resolved/cancelled)된 요청: 본문 카드를 펼쳐지지 않고 1줄 이력(summary)로 접고
  // 상세 증거·후속 실행 상태는 기본 접힘 details 안에 그대로 보존한다(감사 필드·버튼 계약 무변경).
  const decisionState = requestState?.identity === "exact" ? requestState.decision : null;
  if (requestState && decisionState && (decisionState.status === "resolved" || decisionState.status === "cancelled")) {
    const result = decisionState.result;
    const resultSummary = decisionState.status === "cancelled"
      ? `· ${L(lang, { en: "cancelled", ko: "취소됨" })}`
      : result
        ? `· ${result.actionId} · ${result.outcome}${result.selectedOptionIds.length > 0 && !(result.selectedOptionIds.length === 1 && result.selectedOptionIds[0] === result.actionId) ? ` (${result.selectedOptionIds.join(", ")})` : ""}`
        : "";
    return (
      <li data-human-operator-lifecycle={scope.lifecycle} className={cn(HAIRLINE_ROW, "px-3 py-1.5")}>
        <details data-human-operator-history-fold>
          <summary className="flex min-w-0 cursor-pointer items-center gap-2 text-xs">
            <StatusBadge status={scope.missionStatus ?? "unknown"} />
            <span data-human-input-card-badge className={BADGE_PILL}>{cardStatusBadge}</span>
            <span className="min-w-0 truncate font-medium text-foreground">{request.title}</span>
            {resultSummary && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{resultSummary}</span>}
            {requestState.attention === true && <AttentionPill value="needed" />}
            {requestState.attention === false && <AttentionPill value="none" />}
            {requestState.attention === null && <AttentionPill value="unknown" />}
            <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground">{formatRequestTime(decisionState.resolvedAt ?? decisionState.cancelledAt ?? request.timestamp)}</span>
          </summary>
          <div className="mt-2 space-y-1.5 border-t border-border pt-2">
            <Button asChild variant="outline" size="sm" className="w-full shrink-0 lg:w-auto">
              <Link to={missionLink(request)}>{L(lang, { en: "Open mission", ko: "미션 열기" })}<ExternalLink className="ml-1.5 h-3.5 w-3.5" /></Link>
            </Button>
            {evidenceBody}
            <RequestDecisionState state={requestState} />
          </div>
        </details>
      </li>
    );
  }

  // 상태 C — 카드 미연결·상태 미확인(legacy/malformed/missing/ambiguous/unsupported) 행은 기존 렌더링 유지.
  return (
    <li data-human-operator-lifecycle={scope.lifecycle} className={cn(HAIRLINE_ROW, "p-3 [&>article]:border-0 [&>article]:bg-transparent")}>
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={request.severity ?? "attention"} />
            <StatusBadge status={scope.missionStatus ?? "unknown"} />
            <span data-human-input-card-badge className={BADGE_PILL}>{cardStatusBadge}</span>
            {(!requestState || requestState.attention === null) ? <AttentionPill value="unknown" /> : <AttentionPill value={requestState.attention ? "needed" : "none"} />}
            <span className="font-mono text-[11px] text-muted-foreground">{formatRequestTime(request.timestamp)}</span>
          </div>
          <div>
            <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">{request.title}</h2>
            <div className="mt-1 space-y-1">{evidenceBody}</div>
          </div>
        </div>
        <Button asChild variant="outline" size="sm" className="w-full shrink-0 lg:w-auto">
          <Link to={missionLink(request)}>{L(lang, { en: "Open mission", ko: "미션 열기" })}<ExternalLink className="ml-1.5 h-3.5 w-3.5" /></Link>
        </Button>
      </div>
      {requestState?.identity === "exact" && requestStateProblem === null && <RequestDecisionState state={requestState} />}
    </li>
  );
}

export function focusOperatorDecisionSuccessTarget(root: ParentNode = document) {
  const target = root.querySelector<HTMLElement>(
    "[data-operator-decision-heading], [data-operator-decision-attention-heading], [data-human-operator-empty-heading]",
  );
  target?.focus();
}

export function HumanOperator() {
  const lang = useCompanyLanguage();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const toast = useOptionalToast();
  const queryClient = useQueryClient();
  const [focusAfterSuccess, setFocusAfterSuccess] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setBreadcrumbs([{ label: "Human Operator" }]), [setBreadcrumbs]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable || target.closest?.('[role="dialog"], dialog'))) return;
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const requestsQuery = useQuery({
    queryKey: selectedCompanyId ? queryKeys.missions.humanOperatorRequests(selectedCompanyId) : ["missions", "human-operator-requests"],
    queryFn: () => missionsApi.listHumanOperatorRequests(selectedCompanyId!),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
  });
  const missionsQuery = useQuery({
    queryKey: selectedCompanyId ? queryKeys.missions.list(selectedCompanyId) : ["missions"],
    queryFn: () => missionsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId, staleTime: 30_000, refetchInterval: 30_000,
  });
  const pendingQuery = useQuery({
    queryKey: selectedCompanyId ? queryKeys.operatorDecisions.list(selectedCompanyId, "pending") : ["operator-decisions", "pending"],
    queryFn: () => operatorDecisionsApi.list(selectedCompanyId!, "pending"),
    enabled: !!selectedCompanyId,
    refetchInterval: 30_000,
  });
  // [2026-10-20 운영자 승인] resolved/cancelled 이력(attention·history 뷰)은 가져오지 않는다.
  // 두 뷰가 회사 전체 카드를 N+1로 로드해 페이지를 2.5s+ 지연시켰고 표시 대상도 아니었다.
  // 활성(pending) 카드와 요청 행만 조회한다.

  useEffect(() => {
    if (!focusAfterSuccess) return;
    const frame = requestAnimationFrame(() => {
      focusOperatorDecisionSuccessTarget();
      setFocusAfterSuccess(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusAfterSuccess, pendingQuery.data, requestsQuery.data]);

  if (!selectedCompanyId) {
    return <EmptyState icon={UserRoundCheck} message="Select a company to view human operator requests." />;
  }
  if (requestsQuery.isLoading || pendingQuery.isLoading) {
    return <PageSkeleton variant="approvals" />;
  }

  const requests = requestsQuery.data ?? [];
  const pending = pendingQuery.data?.data ?? [];
  const surface = selectHumanOperatorSurface({
    companyId: selectedCompanyId,
    missions: missionsQuery.isError ? undefined : missionsQuery.data,
    requests,
    pendingDecisions: pending,
    pendingNextCursor: pendingQuery.data?.page.nextCursor,
  });
  const error = requestsQuery.error ?? pendingQuery.error ?? missionsQuery.error;
  const isFetching = requestsQuery.isFetching || pendingQuery.isFetching || missionsQuery.isFetching;

  async function refreshDecisionSurfaces() {
    await Promise.all([
      queryKeys.operatorDecisions.list(selectedCompanyId!, "pending"), queryKeys.missions.humanOperatorRequests(selectedCompanyId!),
      queryKeys.missions.list(selectedCompanyId!), queryKeys.sidebarBadges(selectedCompanyId!), queryKeys.activity(selectedCompanyId!),
    ].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    setFocusAfterSuccess(true);
  }

  async function resolveDecision(id: string, input: ResolveOperatorDecisionInput) {
    await operatorDecisionsApi.resolve(id, input);
    toast?.pushToast({ title: L(lang, { en: "Decision resolved", ko: "결정이 처리되었습니다" }), body: `${input.actionId} · ${id.slice(0, 8)}`, tone: "success" });
    await refreshDecisionSurfaces();
  }

  async function refreshAll() {
    await Promise.all([requestsQuery.refetch(), pendingQuery.refetch(), missionsQuery.refetch()]);
  }

  const sections = buildOperatorSections(lang, surface);
  const sectionCount = (s: HumanOperatorSurfaceSection) => s.cards.length + s.requests.length;
  const trimmedQuery = searchQuery.trim();
  const hasFilter = trimmedQuery.length > 0;
  const filteredSections = hasFilter
    ? sections.map((s) => ({ ...s, data: { cards: s.data.cards.filter((i) => matchesOperatorSearch(i, trimmedQuery)), requests: s.data.requests.filter((i) => matchesOperatorSearch(i, trimmedQuery)) } }))
    : sections;
  const filteredDisplayedCount = filteredSections.reduce((n, s) => n + sectionCount(s.data), 0);
  // Active is always shown (it owns the empty-state heading); other groups only when they hold rows.
  const visibleSections = filteredSections.filter((s) => s.lifecycle === "active" || sectionCount(s.data) > 0);
  const pendingCardCount = sections.reduce((n, s) => n + s.data.cards.length, 0);
  const attentionCount = sections.reduce((n, s) => n + s.data.requests.filter((r) => r.requestState?.attention === true).length, 0);
  const missionStatusNotice = missionStatusNoticeLabel(lang, missionsQuery);
  const displayedLabel = displayedCountLabel(lang, surface.displayedCount, surface.pendingPageIncomplete);
  const recentWindowNotice = L(lang, { en: "Showing a bounded recent request window; this is not a total or a count of all pending work.", ko: "최근 요청 일부 표시이며 전체 요청 또는 전체 대기 수가 아닙니다." });
  const stripCells = [
    { label: L(lang, { en: "Pending cards", ko: "대기 카드" }), value: pendingCardCount, dot: cn("bg-amber-500 dark:bg-amber-400", pendingCardCount > 0 && "animate-pulse") },
    { label: L(lang, { en: "Requests", ko: "요청" }), value: requests.length, dot: "bg-[var(--pw-cobalt)]" },
    { label: L(lang, { en: "Attention", ko: "주의 필요" }), value: attentionCount, dot: attentionCount > 0 ? "bg-rose-500 dark:bg-rose-400" : "bg-muted-foreground/50" },
    { label: L(lang, { en: "Active/planning", ko: "활성/계획" }), value: surface.activeCount, dot: surface.activeCount > 0 ? "bg-[var(--pw-cobalt)]" : "bg-muted-foreground/50" },
  ];

  return (
    <div className="space-y-2 tabular-nums">
      {/* 1-row 5-cell cockpit strip: human queue telemetry */}
      <div className="cockpit-strip w-full gap-0 rounded-xl border-border bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_6px_24px_-10px_rgba(0,0,0,0.65)]" role="group" aria-label={L(lang, { en: "Human operator queue", ko: "사람 운영자 대기열" })}>
        {stripCells.map((cell) => (
          <div key={cell.label} className="cockpit-cell min-w-0 flex-1 justify-center">
            <span aria-hidden className={`h-1.5 w-1.5 shrink-0 rounded-full ${cell.dot}`} />
            <span className="truncate uppercase tracking-wide">{cell.label}</span>
            <b className="ml-1">{cell.value}</b>
          </div>
        ))}
        <div className="cockpit-cell min-w-0 shrink-0">
          <span className="truncate uppercase tracking-wide">{L(lang, { en: "Displayed", ko: "표시" })}</span>
          <b className="ml-1 text-[var(--pw-cobalt)]">{surface.displayedCount}</b>
        </div>
      </div>

      {/* Tight 40px toolbar: lifecycle section tabs · bounded-window notices · refresh action */}
      <div className="cockpit-toolbar h-10 rounded-xl border border-border bg-card px-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_6px_24px_-10px_rgba(0,0,0,0.65)]">
        <div role="group" aria-label={L(lang, { en: "Jump to a mission group", ko: "미션 그룹으로 이동" })} className="flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted p-0.5">
          {visibleSections.map((s) => (
            <button key={s.lifecycle} type="button" className={TAB_CLASS}
              onClick={() => document.getElementById(`human-operator-${s.lifecycle}-heading`)?.scrollIntoView?.({ block: "start" })}>
              {s.title} <span className="ml-1 font-mono text-[10px] text-muted-foreground">{sectionCount(s.data)}</span>
            </button>
          ))}
        </div>
        <div className="ml-2 flex min-w-0 flex-1 items-center gap-2 text-[11px]">
          <p aria-live="polite" className="shrink-0 font-semibold text-foreground">{displayedLabel}</p>
          <p data-human-operator-recent-window className="min-w-0 truncate text-muted-foreground" title={recentWindowNotice}>{recentWindowNotice}</p>
        </div>
        <Button type="button" variant="outline" size="sm" className="ml-2 h-7 shrink-0 border-border bg-card px-2.5 text-xs text-foreground hover:bg-muted" onClick={() => void refreshAll()} disabled={isFetching}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
          {isFetching ? "Refreshing" : "Refresh"}
        </Button>
      </div>

      <div data-human-operator-filter-bar className="flex items-center gap-2 rounded-xl border border-border bg-card px-2.5 py-1.5 text-xs shadow-sm">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <label htmlFor="human-operator-quick-filter" className="sr-only">
          {L(lang, { en: "Filter pending cards and requests", ko: "대기 카드 및 요청 필터" })}
        </label>
        <input
          ref={searchInputRef} id="human-operator-quick-filter" data-human-operator-filter-input type="text"
          value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape" && searchQuery) { e.preventDefault(); setSearchQuery(""); } }}
          placeholder={L(lang, { en: "Filter by title, symptom, mission, agent, or ID… (/)", ko: "제목, 증상, 미션, 에이전트 또는 ID로 필터… (/)" })}
          aria-label={L(lang, { en: "Filter pending cards and requests", ko: "대기 카드 및 요청 필터" })}
          className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
        />
        {hasFilter && (
          <span data-human-operator-filter-count aria-live="polite" className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
            {filteredDisplayedCount} / {surface.displayedCount}
          </span>
        )}
        {searchQuery.length > 0 && (
          <button
            type="button" data-human-operator-filter-clear aria-label="Clear filter"
            onClick={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>

      {error && <div className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" role="alert">
        <AlertTriangle className="h-4 w-4 shrink-0" /><span className="min-w-0 flex-1 truncate">{error instanceof Error ? error.message : "Failed to load Human Operator work."}</span>
      </div>}

      {missionStatusNotice && <p className="truncate text-xs text-muted-foreground" aria-live={missionsQuery.isError ? undefined : "polite"} role={missionsQuery.isError ? "alert" : "status"}>{missionStatusNotice}</p>}

      {visibleSections.map(({ lifecycle, title, note, data }) => {
        const count = sectionCount(data);
        const headingId = `human-operator-${lifecycle}-heading`;
        return (
          <section key={lifecycle} aria-labelledby={headingId} className="scroll-mt-2 space-y-1.5">
            <h2 id={headingId} className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
              {title} <b className="font-mono text-[10px] font-medium text-[var(--pw-cobalt)]">{count}</b>
              <span className="sr-only">{L(lang, { en: `${count} displayed`, ko: `${count}개 표시` })}</span>
            </h2>
            {note && count > 0 && <p className="text-xs text-muted-foreground">{note}</p>}
            {data.cards.length > 0 && (
              <div aria-label={L(lang, { en: "Pending Interactive Cards", ko: "대기 중인 인터랙티브 카드" })} className="space-y-1.5 [&>article]:rounded-xl [&>article]:border-border [&>article]:bg-card [&>article]:shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:[&>article]:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_6px_24px_-10px_rgba(0,0,0,0.65)]">
                <h3 className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">{L(lang, { en: "Pending Interactive Cards", ko: "대기 중인 인터랙티브 카드" })}</h3>
                {data.cards.map(({ decision }) => <OperatorDecisionCard key={decision.id} decision={decision} onResolve={resolveDecision} />)}
              </div>
            )}
            {lifecycle === "active" && <ExternalAutomationApprovals />}
            {data.requests.length > 0 && <ul className="space-y-1.5">{data.requests.map((row) => <HumanOperatorRow key={row.request.id} {...row} onResolve={resolveDecision} />)}</ul>}
            {hasFilter && surface.displayedCount > 0 && filteredDisplayedCount === 0 && lifecycle === "active" && (
              <div data-human-operator-filter-empty className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-3 text-sm">
                <p className="text-pretty text-muted-foreground">{L(lang, { en: `No matches for "${trimmedQuery}".`, ko: `"${trimmedQuery}"에 일치하는 항목이 없습니다.` })}</p>
                <Button type="button" variant="outline" size="sm" onClick={() => { setSearchQuery(""); searchInputRef.current?.focus(); }}>{L(lang, { en: "Reset filter", ko: "필터 초기화" })}</Button>
              </div>
            )}
            {surface.displayedCount === 0 && lifecycle === "active" && (
              <h3 data-human-operator-empty-heading tabIndex={-1} className="text-sm font-medium text-foreground">
                {L(lang, { en: "No requests in this recent window.", ko: "최근 요청 범위에 표시할 요청이 없습니다." })}
              </h3>
            )}
          </section>
        );
      })}
    </div>
  );
}
