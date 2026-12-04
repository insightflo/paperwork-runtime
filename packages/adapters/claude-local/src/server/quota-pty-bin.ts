import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CLAUDE_QUOTA_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");

export function resolveClaudeQuotaPtyBin({
  repoRoot = DEFAULT_CLAUDE_QUOTA_REPO_ROOT,
  env = process.env,
  existsSync: exists = existsSync,
}: { repoRoot?: string; env?: NodeJS.ProcessEnv; existsSync?: (p: string) => boolean } = {}): string {
  const rawPrimary = env.PAPERWORK_CLAUDE_QUOTA_PTY_BIN;
  const rawLegacy = env.PAPERCLIP_CLAUDE_QUOTA_PTY_BIN;
  const override =
    rawPrimary !== undefined && rawPrimary.trim() !== ""
      ? { key: "PAPERWORK_CLAUDE_QUOTA_PTY_BIN", value: rawPrimary.trim() }
      : rawLegacy !== undefined && rawLegacy.trim() !== ""
        ? { key: "PAPERCLIP_CLAUDE_QUOTA_PTY_BIN", value: rawLegacy.trim() }
        : rawPrimary !== undefined
          ? { key: "PAPERWORK_CLAUDE_QUOTA_PTY_BIN", value: rawPrimary.trim() }
          : rawLegacy !== undefined
            ? { key: "PAPERCLIP_CLAUDE_QUOTA_PTY_BIN", value: rawLegacy.trim() }
            : null;
  if (override !== null) {
    if (!override.value || !path.isAbsolute(override.value)) {
      throw new Error(`${override.key} must be a non-empty absolute path.`);
    }
    if (!exists(override.value)) throw new Error(`${override.key} does not exist: ${override.value}`);
    return override.value;
  }
  if (!path.isAbsolute(repoRoot)) throw new Error("Claude quota PTY repoRoot must be an absolute path.");
  const binaryNames = ["paperwork-claude-quota-pty", "paperclip-claude-quota-pty"];
  const baseDirs = [
    path.join(repoRoot, "target", "release"),
    path.join(repoRoot, "crates", "claude-quota-pty", "target", "release"),
    path.join(repoRoot, "target", "debug"),
  ];
  const candidates = binaryNames.flatMap((bin) => baseDirs.map((dir) => path.join(dir, bin)));
  const found = candidates.find((candidate) => exists(candidate));
  if (!found) throw new Error(`Claude quota PTY binary not found. Searched: ${candidates.join(", ")}`);
  return found;
}
