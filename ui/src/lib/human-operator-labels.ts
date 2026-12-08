import type { CompanyDefaultLanguage } from "@paperwork/shared";
import type { HumanOperatorRequestStateV1 } from "@paperwork/shared/types/human-operator-request-state";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import type { MissionHumanOperatorRequest } from "../api/missions";
import { L } from "./companyLanguage";
import type { HumanOperatorCardItem, HumanOperatorLifecycle, HumanOperatorRequestItem, HumanOperatorRequestStateProblem, HumanOperatorSurface, HumanOperatorSurfaceSection } from "./human-operator-surface";

export const ATTENTION_TONE = { needed: "bg-rose-500/10 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300", none: "bg-muted text-muted-foreground", unknown: "bg-muted text-muted-foreground" } as const;
export const ATTENTION_LABELS = { needed: { en: "Follow-up attention needed", ko: "후속 실행 확인 필요" }, none: { en: "No follow-up attention reported", ko: "후속 실행 주의 신호 없음" }, unknown: { en: "Attention unknown", ko: "주의 여부 미확인" } } as const;

export const REQUEST_STATE_LABELS = {
  legacy: { en: "Decision state not provided by this server", ko: "이 서버 응답에 결정 상태가 없습니다" }, malformed: { en: "Decision state format is unknown", ko: "결정 상태 형식을 확인할 수 없습니다" },
  "scope-conflict": { en: "Request scope needs review", ko: "요청 범위를 확인해야 합니다" }, "card-conflict": { en: "Decision/card details conflict", ko: "결정과 카드 정보가 일치하지 않습니다" },
  "duplicate-decision": { en: "Decision identity is ambiguous", ko: "결정 연결이 모호합니다" }, unknown: { en: "Decision state is unknown", ko: "결정 상태를 알 수 없습니다" },
  missing: { en: "No exact decision found", ko: "정확히 연결된 결정을 찾지 못했습니다" }, ambiguous: { en: "Decision link is ambiguous", ko: "결정 연결이 모호합니다" },
  unsupported: { en: "Unsupported decision record", ko: "지원하지 않는 결정 기록입니다" }, pending: { en: "Direction pending", ko: "방향 선택 대기" },
  "pending-nocard": { en: "Direction pending · card not loaded", ko: "방향 결정 대기 · 카드 미조회" }, resolved: { en: "Direction decided", ko: "방향 결정됨" },
  cancelled: { en: "Direction cancelled", ko: "방향 결정 취소됨" },
} as const;

export const CONTINUATION_LABELS: Record<string, { en: string; ko: string }> = {
  pending: { en: "Follow-up pending", ko: "후속 실행 대기" }, dispatching: { en: "Follow-up dispatching", ko: "후속 실행 전달 중" },
  blocked: { en: "Follow-up blocked", ko: "후속 실행 차단" }, exhausted: { en: "Follow-up attempts exhausted", ko: "후속 실행 시도 한도 도달" },
  queued: { en: "Follow-up queued", ko: "후속 실행 대기열" }, deferred: { en: "Follow-up deferred", ko: "후속 실행 대기" },
  running: { en: "Follow-up running", ko: "후속 실행 중" }, coalesced: { en: "Follow-up joined an existing run", ko: "기존 실행에 연결됨" },
  completed: { en: "Follow-up completed", ko: "후속 실행 완료" }, skipped: { en: "Follow-up skipped", ko: "후속 실행 건너뜀" },
  failed: { en: "Follow-up failed", ko: "후속 실행 실패" }, cancelled: { en: "Follow-up cancelled", ko: "후속 실행 취소" },
  timed_out: { en: "Follow-up timed out", ko: "후속 실행 시간 초과" }, agent_unrunnable: { en: "Target agent cannot run", ko: "대상 에이전트를 실행할 수 없음" },
  assignee_changed: { en: "Issue assignee changed", ko: "이슈 담당자가 변경됨" }, issue_terminal: { en: "Issue is terminal", ko: "이슈가 종료 상태임" },
};

export function formatRequestTime(value: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}
export function missionLink(request: MissionHumanOperatorRequest): string {
  return `/missions/${request.missionId}${request.issueId ? `?issue=${encodeURIComponent(request.issueId)}` : ""}`;
}
export function requestStateLabel(lang: CompanyDefaultLanguage, state: HumanOperatorRequestStateV1 | null, problem: HumanOperatorRequestStateProblem | null, hasCard: boolean): string {
  if (problem) return L(lang, REQUEST_STATE_LABELS[problem]);
  if (!state) return L(lang, REQUEST_STATE_LABELS.unknown);
  if (state.identity !== "exact") return L(lang, REQUEST_STATE_LABELS[state.identity]);
  if (state.decision?.status === "pending") return L(lang, hasCard ? REQUEST_STATE_LABELS.pending : REQUEST_STATE_LABELS["pending-nocard"]);
  return L(lang, state.decision?.status === "resolved" ? REQUEST_STATE_LABELS.resolved : REQUEST_STATE_LABELS.cancelled);
}
export function continuationStatusLabel(lang: CompanyDefaultLanguage, status: string): string {
  const label = CONTINUATION_LABELS[status];
  return label ? L(lang, label) : L(lang, { en: "Follow-up state unknown", ko: "후속 실행 상태를 알 수 없음" });
}

export function buildOperatorSections(lang: CompanyDefaultLanguage, surface: HumanOperatorSurface): { lifecycle: HumanOperatorLifecycle; title: string; note?: string; data: HumanOperatorSurfaceSection }[] {
  return [
    { lifecycle: "active", title: L(lang, { en: "Active and planning", ko: "활성 및 계획 중" }), data: surface.active },
    { lifecycle: "paused", title: L(lang, { en: "Paused missions", ko: "일시 중지된 미션" }), note: L(lang, { en: "A pending decision remains available while paused. Choosing a direction does not resume the mission.", ko: "미션이 멈춰 있어도 대기 중인 결정은 유지됩니다. 방향을 선택해도 미션이 자동으로 재개되지는 않습니다." }), data: surface.paused },
    { lifecycle: "terminal", title: L(lang, { en: "Completed or cancelled missions", ko: "완료 또는 취소된 미션" }), data: surface.terminal },
    { lifecycle: "unknown", title: L(lang, { en: "Mission status unknown", ko: "미션 상태를 알 수 없음" }), data: surface.unknown },
    { lifecycle: "unscoped", title: L(lang, { en: "Unscoped work", ko: "미션 범위가 없는 작업" }), data: surface.unscoped },
  ];
}

export function missionStatusNoticeLabel(lang: CompanyDefaultLanguage, state: { isLoading: boolean; isError: boolean; isFetching: boolean; isStale: boolean }): string | null {
  if (state.isLoading) return L(lang, { en: "Loading the complete company mission list; scoped items remain visible as unknown until it loads.", ko: "회사 전체 미션 목록을 불러오는 중입니다. 완료될 때까지 범위가 있는 항목은 상태 미확인으로 표시됩니다." });
  if (state.isError) return L(lang, { en: "The mission list could not be loaded; scoped items remain visible as unknown.", ko: "미션 목록을 불러오지 못했습니다. 범위가 있는 항목은 상태 미확인으로 표시됩니다." });
  if (state.isFetching || state.isStale) return L(lang, { en: "Mission status may be stale; displayed groups use the last successful complete list.", ko: "미션 상태가 오래되었을 수 있습니다. 마지막으로 성공한 전체 목록으로 분류했습니다." });
  return null;
}

export function displayedCountLabel(lang: CompanyDefaultLanguage, count: number, incomplete: boolean): string {
  return incomplete
    ? L(lang, { en: `At least ${count} ${count === 1 ? "item" : "items"} displayed; more pending cards exist.`, ko: `항목 ${count}개 이상 표시 중이며, 대기 카드가 더 있습니다.` })
    : L(lang, { en: `${count} ${count === 1 ? "item" : "items"} displayed`, ko: `항목 ${count}개 표시 중` });
}

type OperatorSearchFallback = { id?: string; title?: string; summary?: string | null; symptom?: string | null; missionTitle?: string | null; agentName?: string | null };
export type OperatorSearchableItem = HumanOperatorCardItem | HumanOperatorRequestItem | OperatorDecisionView | MissionHumanOperatorRequest | OperatorSearchFallback;

function decisionFields(d: OperatorDecisionView): (string | null | undefined)[] {
  const hr = d.definition?.humanReview;
  return [d.id, d.title, d.description, d.missionTitle, d.issueIdentifier, d.issueTitle, d.requestedBy?.id, (d as { agentName?: string | null }).agentName, hr?.symptom, hr?.decisionSubject, hr?.interpretation];
}

function requestFields(r: MissionHumanOperatorRequest): (string | null | undefined)[] {
  return [r.id, r.title, r.summary, r.missionTitle, r.issueId, r.requestState?.decision?.id, r.event?.actor?.id, r.event?.title, r.event?.summary, (r as { agentName?: string | null }).agentName];
}

export function matchesOperatorSearch(item: OperatorSearchableItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const parts: (string | null | undefined)[] = [];
  if ("decision" in item && item.decision) parts.push(...decisionFields(item.decision));
  else if ("request" in item && item.request) {
    parts.push(...requestFields(item.request));
    if (item.card) parts.push(...decisionFields(item.card));
  } else if ("definition" in item && item.definition) parts.push(...decisionFields(item));
  else if ("event" in item && item.event) parts.push(...requestFields(item));
  else {
    const f = item as OperatorSearchFallback;
    parts.push(f.id, f.title, f.summary, f.symptom, f.missionTitle, f.agentName);
  }
  return parts.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}
