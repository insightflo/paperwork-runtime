// Thin Rust SSOT adapter — implementation lives exclusively in crates/heartbeat-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import type { heartbeatRuns } from "@paperclipai/db";
import {
  classifyHeartbeatRunFailureViaRust,
  containsToolLimitLifecycleFailureViaRust,
  heartbeatRunFailureTextViaRust,
} from "./heartbeat-core-client.js";

export type HeartbeatFailureClassification = {
  category: "timeout" | "cancelled" | "overload" | "quota" | "auth" | "command" | "adapter";
  reasonCode: string;
  summary: string;
  fallbackCandidates: string[];
};

export function heartbeatRunFailureText(input: {
  errorCode?: string | null;
  errorMessage?: string | null;
  stdoutExcerpt?: string | null;
  stderrExcerpt?: string | null;
}) {
  return heartbeatRunFailureTextViaRust(input);
}

export function classifyHeartbeatRunFailure(input: {
  status: string;
  adapterType?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  stdoutExcerpt?: string | null;
  stderrExcerpt?: string | null;
  provider?: string | null;
  model?: string | null;
  command?: string | null;
}): HeartbeatFailureClassification {
  return classifyHeartbeatRunFailureViaRust(input);
}

export function containsToolLimitLifecycleFailure(run: typeof heartbeatRuns.$inferSelect) {
  return containsToolLimitLifecycleFailureViaRust(run);
}
