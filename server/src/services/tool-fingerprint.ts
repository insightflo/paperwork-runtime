// Thin Rust SSOT adapter — implementation lives exclusively in crates/tool-hygiene-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  computeAgentToolFingerprintViaRust,
  hasToolSurfaceChangedViaRust,
} from "./tool-hygiene-core-client.js";

export interface McpServerFingerprintEntry {
  name: string;
  command?: string;
  args?: readonly string[];
  url?: string;
  disabledTools?: readonly string[];
}

export interface AgentToolFingerprintInput {
  adapterType: string;
  model?: string | null;
  thinkingEffort?: string | null;
  cwd?: string | null;
  instructionsFileName?: string | null;
  instructionsText?: string | null;
  mcpServers?: readonly McpServerFingerprintEntry[];
  allowedTools?: readonly string[];
  disabledTools?: readonly string[];
  envKeys?: Readonly<Record<string, string | undefined>>;
}

export function computeAgentToolFingerprint(input: AgentToolFingerprintInput): string {
  return computeAgentToolFingerprintViaRust(input);
}

export function hasToolSurfaceChanged(
  previousFingerprint: string | null | undefined,
  currentInput: AgentToolFingerprintInput,
): { changed: boolean; currentFingerprint: string } {
  return hasToolSurfaceChangedViaRust(previousFingerprint, currentInput);
}
