// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
// null means only that this one step is eligible; remaining resume policy belongs to callers.

import type { StepEligibilityBlocker, StepHistory } from "./types.js";
import { checkStepEligibilityViaRust } from "../workflow-core-client-s7a.js";

export function checkStepEligibility(history: StepHistory): StepEligibilityBlocker | null {
  return checkStepEligibilityViaRust(history);
}
