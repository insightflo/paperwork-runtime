import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import { matchesOperatorSearch } from "./human-operator-labels";
import type { HumanOperatorCardItem, HumanOperatorLifecycle, HumanOperatorRequestItem, HumanOperatorSurfaceSection } from "./human-operator-surface";

export type OperatorFilterTabId = "all" | "pending" | "resolved" | "high_risk";
export type OperatorFilterTabCounts = Record<OperatorFilterTabId, number>;
export interface OperatorFilterTabDef {
  id: OperatorFilterTabId;
  shortcut: "1" | "2" | "3" | "4";
  label: { en: string; ko: string };
}
export interface OptimisticDecisionStatus {
  status: "resolved";
  actionId: string;
}
export interface OperatorSectionEntry {
  lifecycle: HumanOperatorLifecycle;
  title: string;
  note?: string;
  data: HumanOperatorSurfaceSection;
}
export interface OperatorShortcutContext {
  searchInput: HTMLInputElement | null;
  searchQuery: string;
  onClearSearch: () => void;
  onSelectTab: (tab: OperatorFilterTabId) => void;
  root?: Document | null;
}

export const OPERATOR_FILTER_TABS: readonly OperatorFilterTabDef[] = [
  { id: "all", shortcut: "1", label: { en: "All", ko: "전체" } },
  { id: "pending", shortcut: "2", label: { en: "Pending", ko: "대기 중" } },
  { id: "resolved", shortcut: "3", label: { en: "Resolved", ko: "처리됨" } },
  { id: "high_risk", shortcut: "4", label: { en: "High-Risk", ko: "고위험" } },
] as const;

export const OPEN_OPERATOR_MODAL_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [aria-modal="true"], dialog[open]';
const DECISION_CARD_SELECTOR = '[data-decision-card-id], [id^="decision-"]';

export function isHighRiskDecision(decision: OperatorDecisionView): boolean {
  return (
    decision.priority === "critical" ||
    decision.priority === "high" ||
    decision.continuation?.state === "blocked" ||
    decision.continuation?.state === "exhausted"
  );
}

export function isCardResolved(item: HumanOperatorCardItem, optimistic: Readonly<Record<string, OptimisticDecisionStatus>> = {}): boolean {
  if (optimistic[item.decision.id]?.status === "resolved") return true;
  return item.decision.status === "resolved" || item.decision.status === "cancelled";
}

export function isRequestResolved(item: HumanOperatorRequestItem, optimistic: Readonly<Record<string, OptimisticDecisionStatus>> = {}): boolean {
  if (item.card && optimistic[item.card.id]?.status === "resolved") return true;
  const decision = item.requestState?.identity === "exact" ? item.requestState.decision : null;
  if (decision) {
    if (optimistic[decision.id]?.status === "resolved") return true;
    return decision.status === "resolved" || decision.status === "cancelled";
  }
  return item.request.severity === "approved" || item.request.severity === "completed";
}

export function isRequestHighRisk(item: HumanOperatorRequestItem): boolean {
  if (item.card && isHighRiskDecision(item.card)) return true;
  if (item.requestState?.attention === true) return true;
  return item.request.severity === "blocked" || item.request.severity === "failed";
}

export function matchesOperatorFilterTab(
  item: HumanOperatorCardItem | HumanOperatorRequestItem,
  tab: OperatorFilterTabId,
  optimistic: Readonly<Record<string, OptimisticDecisionStatus>> = {},
): boolean {
  if (tab === "all") return true;
  if ("decision" in item) {
    if (tab === "high_risk") return isHighRiskDecision(item.decision);
    const resolved = isCardResolved(item, optimistic);
    return tab === "resolved" ? resolved : !resolved;
  }
  if (tab === "high_risk") return isRequestHighRisk(item);
  const resolved = isRequestResolved(item, optimistic);
  return tab === "resolved" ? resolved : !resolved;
}

export function sectionItemCount(section: HumanOperatorSurfaceSection): number {
  return section.cards.length + section.requests.length;
}

export function countOperatorFilterTabs(
  sections: readonly OperatorSectionEntry[],
  optimistic: Readonly<Record<string, OptimisticDecisionStatus>> = {},
): OperatorFilterTabCounts {
  const counts: OperatorFilterTabCounts = { all: 0, pending: 0, resolved: 0, high_risk: 0 };
  for (const section of sections) {
    for (const card of section.data.cards) {
      counts.all += 1;
      if (isCardResolved(card, optimistic)) counts.resolved += 1;
      else counts.pending += 1;
      if (isHighRiskDecision(card.decision)) counts.high_risk += 1;
    }
    for (const req of section.data.requests) {
      counts.all += 1;
      if (isRequestResolved(req, optimistic)) counts.resolved += 1;
      else counts.pending += 1;
      if (isRequestHighRisk(req)) counts.high_risk += 1;
    }
  }
  return counts;
}

export function filterOperatorSections(
  sections: readonly OperatorSectionEntry[],
  tab: OperatorFilterTabId,
  searchQuery: string,
  optimistic: Readonly<Record<string, OptimisticDecisionStatus>> = {},
) {
  const trimmedQuery = searchQuery.trim();
  const hasSearch = trimmedQuery.length > 0;
  const tabCounts = countOperatorFilterTabs(sections, optimistic);
  const filteredSections = sections.map((section) => ({
    ...section,
    data: {
      cards: section.data.cards.filter((c) => matchesOperatorFilterTab(c, tab, optimistic) && (!hasSearch || matchesOperatorSearch(c, trimmedQuery))),
      requests: section.data.requests.filter((r) => matchesOperatorFilterTab(r, tab, optimistic) && (!hasSearch || matchesOperatorSearch(r, trimmedQuery))),
    },
  }));
  const filteredDisplayedCount = filteredSections.reduce((n, s) => n + sectionItemCount(s.data), 0);
  const visibleSections = filteredSections.filter((s) => s.lifecycle === "active" || sectionItemCount(s.data) > 0);
  const pendingCardCount = sections.reduce((n, s) => n + s.data.cards.filter((c) => !isCardResolved(c, optimistic)).length, 0);
  const attentionCount = sections.reduce((n, s) => n + s.data.requests.filter((r) => r.requestState?.attention === true).length, 0);
  return { trimmedQuery, hasActiveFilter: hasSearch || tab !== "all", tabCounts, filteredSections, visibleSections, filteredDisplayedCount, pendingCardCount, attentionCount };
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return target instanceof Element && target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
  }
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable) return true;
  return target.closest('[contenteditable="true"], [contenteditable=""]') !== null;
}

export function hasOpenOperatorModal(root: Document | null = typeof document !== "undefined" ? document : null): boolean {
  if (!root) return false;
  for (const el of root.querySelectorAll(OPEN_OPERATOR_MODAL_SELECTOR)) {
    if (!el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && el.getAttribute("data-state") !== "closed") return true;
  }
  return false;
}

export function isOperatorShortcutBlocked(event: KeyboardEvent, root: Document | null = typeof document !== "undefined" ? document : null): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return true;
  if (isEditableElement(event.target)) return true;
  const targetIsGlobal =
    event.target === null || (typeof window !== "undefined" && event.target === window) || event.target === root || event.target === root?.body || event.target === root?.documentElement;
  if (targetIsGlobal && root && isEditableElement(root.activeElement)) return true;
  return hasOpenOperatorModal(root);
}

export function findFocusedDecisionCard(target: EventTarget | null, root: Document | null = typeof document !== "undefined" ? document : null): HTMLElement | null {
  const candidate = target instanceof Element && target !== root?.body && target !== root?.documentElement ? target : (root?.activeElement ?? null);
  return candidate instanceof Element ? candidate.closest<HTMLElement>(DECISION_CARD_SELECTOR) : null;
}

export function selectDecisionCardOptionByNumber(card: HTMLElement, zeroBasedIndex: number): boolean {
  const choiceOptions = card.querySelectorAll<HTMLElement>("[data-operator-choice-option]");
  const options = choiceOptions.length > 0 ? choiceOptions : card.querySelectorAll<HTMLElement>("[data-operator-decision-option]");
  if (options.length === 0) return false;
  const option = options[zeroBasedIndex];
  if (option && option.getAttribute("aria-disabled") !== "true" && !(option instanceof HTMLButtonElement && option.disabled)) {
    option.click();
    option.focus();
  }
  return true;
}

export function handleOperatorKeyDown(event: KeyboardEvent, ctx: OperatorShortcutContext): void {
  const root = ctx.root ?? (typeof document !== "undefined" ? document : null);
  if (event.key === "Escape") {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || hasOpenOperatorModal(root)) return;
    if (ctx.searchQuery.length > 0) { event.preventDefault(); ctx.onClearSearch(); return; }
    const active = root?.activeElement;
    if (active instanceof HTMLElement && (active === ctx.searchInput || findFocusedDecisionCard(event.target, root))) {
      event.preventDefault();
      active.blur();
    }
    return;
  }
  if (isOperatorShortcutBlocked(event, root)) return;
  if (event.key === "/") { event.preventDefault(); ctx.searchInput?.focus(); return; }
  if (event.key === "1" || event.key === "2" || event.key === "3" || event.key === "4") {
    const idx = Number(event.key) - 1;
    const activeCard = findFocusedDecisionCard(event.target, root);
    if (activeCard && selectDecisionCardOptionByNumber(activeCard, idx)) { event.preventDefault(); return; }
    const tab = OPERATOR_FILTER_TABS[idx];
    if (tab) { event.preventDefault(); ctx.onSelectTab(tab.id); }
  }
}

export function handleOperatorTablistKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  activeTab: OperatorFilterTabId,
  onSelectTab: (tab: OperatorFilterTabId) => void,
): void {
  const currentIdx = OPERATOR_FILTER_TABS.findIndex((t) => t.id === activeTab);
  const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  const nextIdx = delta !== 0 ? (currentIdx + delta + OPERATOR_FILTER_TABS.length) % OPERATOR_FILTER_TABS.length : event.key === "Home" ? 0 : event.key === "End" ? OPERATOR_FILTER_TABS.length - 1 : -1;
  if (nextIdx < 0) return;
  event.preventDefault();
  const nextTab = OPERATOR_FILTER_TABS[nextIdx]!;
  onSelectTab(nextTab.id);
  event.currentTarget.querySelector<HTMLButtonElement>(`[data-human-operator-tab="${nextTab.id}"]`)?.focus();
}
