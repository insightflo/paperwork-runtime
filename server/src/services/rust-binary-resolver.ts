import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toLegacyPaperclipEnvKey, toPaperworkEnvKey } from "@paperwork/shared/env-compat";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RESOLVED_RUST_BINARY_CACHE = new Map<string, string>();

/**
 * Resolves a Rust SSOT engine binary path.
 * Priority:
 *   1. Explicit env override (must be an absolute path without NUL; relative/invalid throws)
 *   2. Workspace staged release binary:    crates/<crateDir>/target/release/<binaryName>
 *   3. Prebuilt hardened multicall binary: .paperwork-core/bin/<binaryName>
 *   4. Workspace unified release binary:   target/release/<binaryName>
 *   5. Workspace unified debug binary:     target/debug/<binaryName>
 */
export function resolveRustBinary(
  envKey: string,
  crateDir: string,
  binaryName: string,
): string {
  const primaryEnvKey = toPaperworkEnvKey(envKey);
  const legacyEnvKey = primaryEnvKey !== envKey ? envKey : toLegacyPaperclipEnvKey(primaryEnvKey);
  const rawPrimary = process.env[primaryEnvKey];
  const rawLegacy = legacyEnvKey !== primaryEnvKey ? process.env[legacyEnvKey] : undefined;
  const resolvedEnv =
    rawPrimary !== undefined && rawPrimary.trim() !== ""
      ? { key: primaryEnvKey, value: rawPrimary }
      : rawLegacy !== undefined && rawLegacy.trim() !== ""
        ? { key: legacyEnvKey, value: rawLegacy }
        : rawPrimary !== undefined && rawPrimary !== ""
          ? { key: primaryEnvKey, value: rawPrimary }
          : rawLegacy !== undefined && rawLegacy !== ""
            ? { key: legacyEnvKey, value: rawLegacy }
            : { key: primaryEnvKey, value: undefined };
  const configured = resolvedEnv.value;
  const cacheKey = `${primaryEnvKey}\0${legacyEnvKey}\0${resolvedEnv.key}\0${configured}\0${crateDir}\0${binaryName}`;
  const cached = RESOLVED_RUST_BINARY_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;

  const cacheResolved = (resolved: string): string => {
    RESOLVED_RUST_BINARY_CACHE.set(cacheKey, resolved);
    return resolved;
  };

  if (configured !== undefined && configured !== "") {
    if (configured.includes("\0") || !path.isAbsolute(configured)) {
      throw new Error(`[rust-ssot] Invalid ${resolvedEnv.key}: expected absolute path, got "${configured}"`);
    }
    return cacheResolved(configured);
  }

  const binaryNames = binaryName.startsWith("paperwork-")
    ? [binaryName, `paperclip-${binaryName.slice("paperwork-".length)}`]
    : binaryName.startsWith("paperclip-")
      ? [`paperwork-${binaryName.slice("paperclip-".length)}`, binaryName]
      : [binaryName];
  const baseDirs = [
    path.join(REPO_ROOT, "crates", crateDir, "target", "release"),
    path.join(REPO_ROOT, ".paperwork-core", "bin"),
    path.join(REPO_ROOT, "target", "release"),
    path.join(REPO_ROOT, "target", "debug"),
  ];
  const candidates = baseDirs.flatMap((dir) => binaryNames.map((name) => path.join(dir, name)));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return cacheResolved(candidate);
  }

  const checkedKeys = primaryEnvKey === legacyEnvKey ? primaryEnvKey : `${primaryEnvKey}/${legacyEnvKey}`;
  throw new Error(
    `[rust-ssot] Missing Rust engine binary "${binaryName}" (checked ${checkedKeys} and ${candidates.join(", ")})`,
  );
}
