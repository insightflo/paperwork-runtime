// Thin Rust SSOT adapter — implementation lives exclusively in crates/runtime-guard-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { extractRuntimeCommandViaRust } from "./runtime-guard-core-client.js";

export function extractRuntimeCommand(adapterType: string, line: string) {
  return extractRuntimeCommandViaRust(adapterType, line);
}
