// Thin Rust SSOT adapter — implementation lives exclusively in crates/heartbeat-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { outputValidationViaRust } from "./heartbeat-core-client.js";

export function canApplyMissingWorkProductRegistrationGate(issue: {
  originKind: string | null;
  title?: string | null;
  description?: string | null;
}, stepRunRequiresWorkProduct?: boolean) {
  return outputValidationViaRust({ issue, stepRunRequiresWorkProduct }).gate;
}

/**
 * workflow_step_runs.metadata 에서 graphWorkProductRequired 플래그를 3상으로 판정.
 * - true  → 명시 산출물 step (gate 발동)
 * - false → 명시 비산출물 step (gate 스킵, 휴리스틱도 무시)
 * - undefined → 필드 미스탬프(legacy row / metadata={} / non-boolean)
 */
export function resolveStepRunRequiresWorkProduct(metadata: unknown): boolean | undefined {
  return outputValidationViaRust({ issue: {}, metadata }).stepRequires;
}
