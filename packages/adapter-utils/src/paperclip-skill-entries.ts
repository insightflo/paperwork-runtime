import fs from "node:fs/promises";
import path from "node:path";

export interface PaperclipSkillEntry {
  key: string;
  runtimeName: string;
  source: string;
  required?: boolean;
  requiredReason?: string | null;
}

const PAPERCLIP_SKILL_ROOT_RELATIVE_CANDIDATES = [
  "../../skills",
  "../../../../../skills",
];

function resolveSkillRootCandidates(moduleDir: string, additionalCandidates: string[]): string[] {
  const candidates = [
    ...PAPERCLIP_SKILL_ROOT_RELATIVE_CANDIDATES.map((relativePath) => path.resolve(moduleDir, relativePath)),
    ...additionalCandidates.map((candidate) => path.resolve(candidate)),
  ];
  const seenRoots = new Set<string>();
  const deduped: string[] = [];
  for (const root of candidates) {
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    deduped.push(root);
  }
  return deduped;
}

interface SkillRootScan {
  root: string;
  rootMtimeMs: number;
  /** Candidates ahead of `root` in resolution order. The cached resolution is
   * only valid while none of them becomes a directory. */
  blockedCandidates: string[];
}

async function scanSkillRoot(candidates: string[]): Promise<SkillRootScan | null> {
  const blockedCandidates: string[] = [];
  for (const candidate of candidates) {
    const stats = await fs.stat(candidate).catch(() => null);
    if (stats && stats.isDirectory()) {
      return { root: candidate, rootMtimeMs: stats.mtimeMs, blockedCandidates };
    }
    blockedCandidates.push(candidate);
  }
  return null;
}

export async function resolvePaperclipSkillsDir(
  moduleDir: string,
  additionalCandidates: string[] = [],
): Promise<string | null> {
  const scan = await scanSkillRoot(resolveSkillRootCandidates(moduleDir, additionalCandidates));
  return scan?.root ?? null;
}

interface SkillEntriesCacheRecord extends SkillRootScan {
  entries: PaperclipSkillEntry[];
}

// The scan result depends only on the resolved root path and the top-level
// directory names inside it. Any add/remove/rename in the root updates the
// root's own mtime, so root + mtime is a complete invalidation key and a hit
// costs a single stat instead of the per-candidate stats plus readdir every
// heartbeat run otherwise pays. The resolution stat is captured before the
// readdir, so a mid-scan mutation can only make the cached mtime stale
// (forcing a re-scan), never fresh-but-wrong.
const skillEntriesScanCache = new Map<string, SkillEntriesCacheRecord>();

async function isSkillEntriesCacheFresh(record: SkillEntriesCacheRecord): Promise<boolean> {
  const stats = await fs.stat(record.root).catch(() => null);
  if (!stats || !stats.isDirectory() || stats.mtimeMs !== record.rootMtimeMs) return false;
  for (const blocked of record.blockedCandidates) {
    const blockedStats = await fs.stat(blocked).catch(() => null);
    if (blockedStats && blockedStats.isDirectory()) return false;
  }
  return true;
}

export async function listPaperclipSkillEntries(
  moduleDir: string,
  additionalCandidates: string[] = [],
): Promise<PaperclipSkillEntry[]> {
  const candidates = resolveSkillRootCandidates(moduleDir, additionalCandidates);
  const cacheKey = candidates.join("\n");
  const cached = skillEntriesScanCache.get(cacheKey);
  if (cached && (await isSkillEntriesCacheFresh(cached))) {
    return cached.entries.slice();
  }

  const scan = await scanSkillRoot(candidates);
  if (!scan) {
    skillEntriesScanCache.delete(cacheKey);
    return [];
  }

  let entries: PaperclipSkillEntry[];
  try {
    const dirents = await fs.readdir(scan.root, { withFileTypes: true });
    entries = dirents
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        key: `paperclipai/paperclip/${entry.name}`,
        runtimeName: entry.name,
        source: path.join(scan.root, entry.name),
        required: true,
        requiredReason: "Bundled Paperwork skills are always available for local adapters.",
      }));
  } catch {
    skillEntriesScanCache.delete(cacheKey);
    return [];
  }

  // Returned arrays are per-call copies so a mutating consumer cannot corrupt
  // the cached shared instance.
  skillEntriesScanCache.set(cacheKey, { ...scan, entries });
  return entries.slice();
}

export function resetPaperclipSkillEntriesScanCacheForTests(): void {
  skillEntriesScanCache.clear();
}
