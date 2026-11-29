// Thin Rust SSOT adapter — implementation lives exclusively in crates/workflow-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { forwardReachableViaRust } from "../workflow-core-client-s8a.js";
import type { ResumeNode } from "./types.js";

export function forwardReachable(nodes: ResumeNode[], startId: string): string[] {
  return forwardReachableViaRust(nodes, startId);
}
