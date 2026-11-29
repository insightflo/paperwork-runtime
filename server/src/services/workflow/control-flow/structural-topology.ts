// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.

import { getStructuralTopologyErrorsViaRust } from "../workflow-core-client-s7a.js";

export interface StructuralTopologyStep {
  id: string;
  dependencies: string[];
  name?: string;
  title?: string;
  type?: string;
  qaType?: string;
  agentId?: string;
  toolNames?: string[];
}

/** Structural gates validate one producer. A semantic QA that reviews that
 * producer must name both the producer artifact and every related gate. */
export function getStructuralTopologyErrors(steps: StructuralTopologyStep[]): string[] {
  return getStructuralTopologyErrorsViaRust(steps);
}
