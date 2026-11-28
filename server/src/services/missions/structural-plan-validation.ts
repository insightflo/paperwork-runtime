// Thin Rust SSOT adapter — implementation lives exclusively in crates/mission-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { validateDeclaredStructuralPlanViaRust } from "./mission-core-client-s8.js";

type PlanUnit = Record<string, unknown>;

export function validateDeclaredStructuralPlan(
  units: PlanUnit[],
  draftSteps: PlanUnit[] = [],
): string[] {
  return validateDeclaredStructuralPlanViaRust(units, draftSteps);
}
