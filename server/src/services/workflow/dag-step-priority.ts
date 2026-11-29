// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import type { WorkflowStep } from "./dag-engine.js";
import { sortWorkflowStepsByPriorityViaRust } from "./workflow-core-client-s7a.js";

export function sortWorkflowStepsByPriority(steps: WorkflowStep[]): WorkflowStep[] {
  return sortWorkflowStepsByPriorityViaRust(steps);
}
