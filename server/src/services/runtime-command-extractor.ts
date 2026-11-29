// Thin Rust SSOT adapter — implementation lives exclusively in crates/runtime-guard-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import { extractRuntimeCommandViaRust } from "./runtime-guard-core-client.js";

const JSON_OBJECT_MARKER = "{";
const COMMAND_KEY_PATTERN = /"(?:c|\\u0063)(?:o|\\u006[fF])(?:m|\\u006[dD])(?:m|\\u006[dD])(?:a|\\u0061)(?:n|\\u006[eE])(?:d|\\u006[dD])"\s*:/;
const HERMES_SHELL_MARKER = "💻";

export function canLineContainRuntimeCommand(adapterType: string, line: string): boolean {
  if (adapterType === "hermes_local") return line.includes(HERMES_SHELL_MARKER);
  if (!line.includes(JSON_OBJECT_MARKER)) return false;
  return COMMAND_KEY_PATTERN.test(line);
}

export function extractRuntimeCommand(adapterType: string, line: string) {
  if (!canLineContainRuntimeCommand(adapterType, line)) return null;
  return extractRuntimeCommandViaRust(adapterType, line);
}
