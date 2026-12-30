// Stage 26 Wave 3b: human_wait control-flow gate.
// Bridges the Wave 3a decision card into a workflow gate verdict. Reads ONLY the
// structured operator_decisions row (status + result JSON) — there is no natural-language
// parsing anywhere in this module (rule 8: comments/prose are never execution authority).
// Unknown or authority-less structured states fail closed instead of resuming.
import type { Db } from "@paperwork/db";
import type { OperatorDecisionResultJson } from "@paperwork/db";
import {
  buildHumanWaitDecisionInput,
  ensureHumanWaitDecisionCard,
  type HumanWaitDecisionCardParams,
} from "../human-wait-card.js";

/**
 * Structured option ids the Wave 3a card creator writes into definition.options. Kept as
 * local contract constants (the card creator file is not modified in this wave);
 * human-wait-gate.test.ts asserts these ids against buildHumanWaitDecisionInput output
 * so any drift fails tests instead of silently diverging at runtime.
 */
export const HUMAN_WAIT_APPROVE_OPTION_ID = "approve";
export const HUMAN_WAIT_REJECT_OPTION_ID = "reject";
/**
 * [S3-5 request changes] 세 번째 선택지 id — 사람이 "수정 요청"을 회신할 때만 result 에
 * 실린다. 브리프 결정 2: 재작업 권위는 이 구조화 option id(해결된 카드 행)에만 있고,
 * 코멘트 텍스트·에이전트 판정은 결코 권위가 아니다.
 */
export const HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID = "request_changes";

/** Gate verdict without card identity; classifyHumanWaitDecisionRow returns this shape. */
export type HumanWaitGateOutcome =
  | { action: "pause"; reason: "awaiting_human_decision" }
  | { action: "resume"; resolution: "approved" }
  | { action: "rework"; resolution: "request_changes" }
  | { action: "fail"; resolution: "rejected" | "expired" };

/** Gate verdict enriched with the structured card identity. */
export type HumanWaitGateDecision = HumanWaitGateOutcome & {
  /** [S3-3 3] 카드가 없는 pause(결속 run 이 running 이 아님)에서는 null 이다. */
  decisionId: string | null;
  requestKey: string;
};

/** Minimal row shape consumed by the pure classifier (subset of operator_decisions rows). */
export interface HumanWaitDecisionRowShape {
  status: string;
  result: OperatorDecisionResultJson | null;
}

export type HumanWaitGateInput = HumanWaitDecisionCardParams;

/**
 * Classifies one structured operator_decisions row into a gate verdict. Deterministic
 * over (status, result) only:
 * - pending → pause (awaiting human decision)
 * - resolved with approval outcome or approval selection → resume
 * - resolved with a single request_changes selection (and no approve/reject) → rework:
 *   rounds remaining → the step stays pending and the sync's request-changes pass owns
 *   the region reset; no rounds left → the executor fails the step at the limit
 * - resolved without structured approval authority (reject outcome/selection, hold,
 *   empty selection, or a missing result row) → fail closed as rejected
 * - cancelled → fail as rejected (operator withdrawal of the wait)
 * - expired → fail as expired (reserved terminal state for time-based withdrawal)
 * - any unrecognized status → fail closed as rejected
 */
export function classifyHumanWaitDecisionRow(row: HumanWaitDecisionRowShape): HumanWaitGateOutcome {
  if (row.status === "pending") {
    return { action: "pause", reason: "awaiting_human_decision" };
  }
  if (row.status === "resolved") {
    const result = row.result;
    if (result?.outcome === "approve") return { action: "resume", resolution: "approved" };
    if (result?.outcome === "reject") return { action: "fail", resolution: "rejected" };
    const selected = new Set(result?.selectedOptionIds ?? []);
    // The human_wait card resolves via a submit action carrying a single approve/reject
    // selection; that selection is the structured approval authority for this card type.
    if (selected.has(HUMAN_WAIT_APPROVE_OPTION_ID) && !selected.has(HUMAN_WAIT_REJECT_OPTION_ID)) {
      return { action: "resume", resolution: "approved" };
    }
    // [S3-5] request_changes selection is the structured rework authority. Only a pure
    // single request_changes selection classifies as rework; any mixture fails closed
    // as rejected (single-select cards cannot produce it through the resolve contract).
    if (selected.has(HUMAN_WAIT_REQUEST_CHANGES_OPTION_ID)
      && !selected.has(HUMAN_WAIT_APPROVE_OPTION_ID)
      && !selected.has(HUMAN_WAIT_REJECT_OPTION_ID)) {
      return { action: "rework", resolution: "request_changes" };
    }
    return { action: "fail", resolution: "rejected" };
  }
  if (row.status === "expired") {
    return { action: "fail", resolution: "expired" };
  }
  // cancelled and unrecognized statuses end the wait without structured approval.
  return { action: "fail", resolution: "rejected" };
}

/**
 * Gate evaluation for a human_wait workflow step: idempotently ensures the
 * operator_decisions card exists (Wave 3a contract), then classifies its structured
 * state. Identical (company, run, step, generation) inputs always map to the same
 * card, so repeated gate evaluations never duplicate decision cards.
 */
export async function evaluateHumanWaitGate(
  db: Db,
  input: HumanWaitGateInput,
): Promise<HumanWaitGateDecision> {
  const result = await ensureHumanWaitDecisionCard(db, buildHumanWaitDecisionInput(input));
  // [S3-3 3] run 이 running 이 아닌 평가 — 카드 없이 대기: decisionId 없이 pause 로 돌아간다.
  if (result.card == null) {
    return { action: "pause", reason: "awaiting_human_decision", decisionId: null, requestKey: result.requestKey };
  }
  return {
    decisionId: result.card.id,
    requestKey: result.card.requestKey,
    ...classifyHumanWaitDecisionRow(result.card),
  };
}
