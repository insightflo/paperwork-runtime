// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  normalizeWorkflowStepContractViaRust,
  normalizeWorkflowStepMachineChecksViaRust,
} from "./workflow-core-client-s8a.js";
import type { WorkflowStepContract, WorkflowStepMachineCheck } from "@paperclipai/shared";

export function normalizeWorkflowStepContract(raw: unknown): WorkflowStepContract | null {
  return normalizeWorkflowStepContractViaRust(raw);
}

export function normalizeWorkflowStepMachineChecks(raw: unknown): WorkflowStepMachineCheck[] | undefined {
  return normalizeWorkflowStepMachineChecksViaRust(raw);
}
