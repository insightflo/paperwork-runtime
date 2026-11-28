// [display-only] 오너 판정 카드 요약 포맷터. rule 8 준수: 이 텍스트는 표시 전용이며
//   어떤 실행 판단의 근거로 읽히지 않는다.
// Thin Rust SSOT adapter — implementation lives exclusively in crates/mission-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { formatOperatorDecisionSummaryViaRust } from "./mission-core-client-s9.js";

export type OperatorCardSummaryInput = {
  decision: "request_input" | "escalate";
  missionTitle?: string | null;
  issueTitle?: string | null;
  issueIdentifier?: string | null;
  issueId?: string | null;
  reason?: string | null;
  nextAction?: string | null;
  evidence?: string | null;
};

export function formatOperatorDecisionSummary(input: OperatorCardSummaryInput): string {
  return formatOperatorDecisionSummaryViaRust(input);
}
