// server/src/services/workflow/control-flow/structural-gate.ts
//
// [ purpose ] Thin Rust SSOT adapter for hybrid QA structural gates.
//   Implementation lives exclusively in crates/workflow-core; the original TS
//   implementation is archived at tag archive/ts-engines-pre-rust-removal-20261129.

import type { ConditionalEdge } from "./types.js";
import {
  isStructuralGateStepViaRust,
  readStructuralGateProducerTokenViaRust,
  sameStructuralGateProducerTokenViaRust,
} from "../workflow-core-client-s7a.js";

/** Minimal step shape this module needs. WorkflowStep is structurally compatible. */
export interface StructuralGateStep {
  id: string;
  agentId?: string;
  type?: string;
  qaType?: string;
  toolNames?: string[];
  dependencies?: string[];
  conditionalDependencies?: ConditionalEdge[];
}

export type StructuralGateVerdict = "pass" | "request_changes";

/** Immutable producer evidence captured when a structural gate is dispatched. */
export interface StructuralGateProducerToken {
  producerStepId: string;
  iterationIndex: number;
  completedAt: string;
}

export function readStructuralGateProducerToken(value: unknown): StructuralGateProducerToken | null {
  return readStructuralGateProducerTokenViaRust(value);
}

export function sameStructuralGateProducerToken(
  left: StructuralGateProducerToken | null,
  right: StructuralGateProducerToken | null,
): boolean {
  return sameStructuralGateProducerTokenViaRust(left, right);
}

/** Returns true for an issue-less tool step explicitly declared as a structural gate. */
export function isStructuralGateStep(step: StructuralGateStep | null | undefined): boolean {
  return isStructuralGateStepViaRust(step);
}
