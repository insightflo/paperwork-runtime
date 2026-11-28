// Thin Rust SSOT adapter — implementation lives exclusively in crates/runtime-guard-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  extractShellVariableAssignmentsViaRust,
  findRuntimeBroadScanCommandViaRust,
  normalizeRuntimeShellCommandViaRust,
  splitRuntimeShellSegmentsViaRust,
} from "./runtime-guard-core-client.js";
export { extractRuntimeCommand } from "./runtime-command-extractor.js";

interface RuntimeBroadScanCommandInput {
  readonly command: string;
  readonly allowedPaths: readonly string[];
  readonly allowedDirectories: readonly string[];
  readonly workingDirectory?: string | null;
  readonly repoSearchRoot?: string | null;
  readonly shellVariables: ReadonlyMap<string, string>;
  readonly stdinFromPipe?: boolean;
}

interface ShellSegment {
  readonly command: string;
  readonly stdinFromPipe: boolean;
}

export function normalizeRuntimeShellCommand(command: string) {
  return normalizeRuntimeShellCommandViaRust(command);
}

export function splitRuntimeShellSegments(command: string): readonly ShellSegment[] {
  return splitRuntimeShellSegmentsViaRust(command);
}

export function extractShellVariableAssignments(command: string): ReadonlyMap<string, string> {
  return extractShellVariableAssignmentsViaRust(command);
}

export function findRuntimeBroadScanCommand(input: RuntimeBroadScanCommandInput) {
  return findRuntimeBroadScanCommandViaRust(input);
}
