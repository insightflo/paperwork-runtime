// Thin Rust SSOT adapter — implementation lives exclusively in crates/mission-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  isMissionPlanUnitMaterializedViaRust,
  normalizeMissionPlanDependencyGraphViaRust,
  remapCanonicalDependenciesToStepIdsViaRust,
} from "./mission-core-client.js";

type PlanUnit = Record<string, unknown>;
type DraftStep = string | Record<string, unknown>;
export type MissionPlanDependencyDiagnostic = {
  code:
    | "board_only_plan_policy" | "missing_unit_id" | "duplicate_unit_id" | "invalid_dependency_shape"
    | "ambiguous_dependency_ref" | "unresolved_dependency_ref"
    | "ambiguous_dependency_target_ref" | "unresolved_dependency_target_ref"
    | "self_dependency" | "dependency_cycle" | "materialized_dependency_on_filtered_unit";
  message: string;
};

export type CanonicalMissionPlanDependencyGraph = {
  units: PlanUnit[];
  draftSteps: DraftStep[];
  dependencyIndex: number[][];
  materializedUnits: PlanUnit[];
  materializedDependencyIndex: number[][];
};

export type NormalizeMissionPlanDependencyGraphResult = { ok: true; graph: CanonicalMissionPlanDependencyGraph }
  | { ok: false; diagnostics: MissionPlanDependencyDiagnostic[] };

// Metadata/delegation units may depend on executable work, but not the reverse.
export const FILTERED_UNIT_DEPENDENCY_POLICY = "reject-materialized-to-filtered-allow-reverse" as const;

/** Cross-company and non-structural oversight units are metadata/delegation units, not local workflow steps. */
export function isMissionPlanUnitMaterialized(unit: PlanUnit): boolean {
  return isMissionPlanUnitMaterializedViaRust(unit);
}

/** Remaps the canonical adjacency to generated workflow step ids without alias lookup. */
export function remapCanonicalDependenciesToStepIds(
  units: readonly PlanUnit[],
  stepIds: readonly string[],
): string[][] {
  return remapCanonicalDependenciesToStepIdsViaRust(units, stepIds);
}

export function normalizeMissionPlanDependencyGraph(
  selectedExecutionUnits: readonly PlanUnit[],
  draftSteps: readonly DraftStep[] = [],
): NormalizeMissionPlanDependencyGraphResult {
  return normalizeMissionPlanDependencyGraphViaRust(selectedExecutionUnits, draftSteps);
}
