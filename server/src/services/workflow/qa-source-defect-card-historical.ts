// Exact pre-#329 producer contract (c7a091cc^ / 0efbe8ee). Replay reconstruction only.
// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import type { WorkflowVerdictFinding } from "@paperclipai/shared";
import type { QaSourceDefectCardQaRef } from "./qa-source-defect-owner-card.js";
import { buildHistoricalQaSourceDefectCardViaRust } from "./workflow-core-client-s6b.js";

export function buildHistoricalQaSourceDefectCard(input: {
  readonly workflowRunId: string;
  readonly producerStepId: string;
  readonly iteration: number;
  readonly maxIterations: number;
  readonly findings: readonly WorkflowVerdictFinding[];
  readonly qaRefs: readonly QaSourceDefectCardQaRef[];
  readonly missionId: string | null;
  readonly linkIssueId: string | null;
  /** [qa layer feedback loop] 재발 승격된 finding id — 표시 마커([source_data*])/팩트 렌더에만 쓴다. */
  readonly promotedFindingIds?: readonly string[];
}) {
  return buildHistoricalQaSourceDefectCardViaRust(input);
}
