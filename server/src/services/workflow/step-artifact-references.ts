// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import type { ConditionalEdge } from "./control-flow/types.js";
import {
  collectAncestorStepIdsViaRust,
  collectArtifactReferencesViaRust,
  findWorkflowToolReferenceErrorsViaRust,
} from "./workflow-core-client-s7a.js";

export type WorkflowArtifactReferenceStep = {
  id: string;
  dependencies?: readonly string[];
  dependsOn?: readonly string[];
  conditionalDependencies?: readonly ConditionalEdge[];
  toolArgs?: unknown;
};

export const STEP_ARTIFACT_TOKEN = /\{\$steps\.([A-Za-z0-9_-]+)\.(workProductPath|workProductDir|siblingAssetsDir)\}/g;

/** Scan only structural tool argument tokens, never agent prose or output. */
export function collectArtifactReferences(value: unknown, result = new Set<string>()): Set<string> {
  return collectArtifactReferencesViaRust(value, result);
}

/** All forward predecessors are structural ancestors, regardless of their activation condition. */
export function collectAncestorStepIds(currentStepId: string, steps: readonly WorkflowArtifactReferenceStep[]): Set<string> {
  return collectAncestorStepIdsViaRust(currentStepId, steps);
}

export type WorkflowToolReferenceError = {
  stepId: string;
  referencedStepId: string;
  reason: "unknown_step" | "not_ancestor";
};

/** Pure definition validation: ancestry is structural, not proof of execution. */
export function findWorkflowToolReferenceErrors(steps: readonly WorkflowArtifactReferenceStep[]): WorkflowToolReferenceError[] {
  return findWorkflowToolReferenceErrorsViaRust(steps);
}
