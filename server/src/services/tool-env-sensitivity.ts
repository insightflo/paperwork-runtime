// Thin Rust SSOT adapter — implementation lives exclusively in crates/tool-hygiene-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { isSensitiveToolEnvKeyViaRust } from "./tool-hygiene-core-client.js";

// Tool env names only: do not apply token segments to usage fields or activity payloads.
export function isSensitiveToolEnvKey(key: string): boolean {
  return isSensitiveToolEnvKeyViaRust(key);
}
