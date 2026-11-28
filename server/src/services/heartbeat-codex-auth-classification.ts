// Thin Rust SSOT adapter — implementation lives exclusively in crates/heartbeat-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { detectCodexAuthFailureForAutoBlockViaRust } from "./heartbeat-core-client.js";

export type CodexAuthAutoBlockInfo = {
  reasonCode: string;
  authErrorCode: string | null;
};

export function detectCodexAuthFailureForAutoBlock(input: {
  adapterType: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  stdoutExcerpt?: string | null;
  stderrExcerpt?: string | null;
}): CodexAuthAutoBlockInfo | null {
  return detectCodexAuthFailureForAutoBlockViaRust(input).value;
}
