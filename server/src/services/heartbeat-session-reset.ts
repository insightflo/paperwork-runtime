// Thin Rust SSOT adapter — implementation lives exclusively in crates/heartbeat-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { sessionResetViaRust } from "./heartbeat-core-client.js";

export function hasWorkflowQaReworkContract(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  return sessionResetViaRust(contextSnapshot).hasQaReworkContract;
}

export function shouldResetTaskSessionForWake(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  return sessionResetViaRust(contextSnapshot).shouldReset;
}

export function describeSessionResetReason(
  contextSnapshot: Record<string, unknown> | null | undefined,
) {
  return sessionResetViaRust(contextSnapshot).reason;
}
