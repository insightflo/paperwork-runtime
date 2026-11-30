import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { ensurePaperclipSkillSymlink } from "@paperclipai/adapter-utils/server-utils";

type PiSkillEntry = {
  key: string;
  runtimeName: string;
  source: string;
};

type LegacySkillCandidate = {
  runtimeName: string;
  source: string;
  managedKey: string | null;
};

// Skill injection memoization: the mkdir + skills-home scan + per-entry symlink
// checks are identical for a given (skillsHome, selected entries, desired
// names) combination, so skip them for TTL ms after a fully successful pass.
// Any injection failure (including warned-but-continued ones) is NOT cached so
// the next run retries. Override with PAPERCLIP_PI_SKILLS_INJECT_TTL_MS.
const DEFAULT_SKILLS_INJECT_TTL_MS = 600_000;
const piSkillsInjectOkUntil = new Map<string, number>();

export function resetPiSkillsInjectCacheForTests(): void {
  piSkillsInjectOkUntil.clear();
}

function resolveSkillsInjectTtlMs(): number {
  const raw = process.env.PAPERCLIP_PI_SKILLS_INJECT_TTL_MS;
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_SKILLS_INJECT_TTL_MS;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SKILLS_INJECT_TTL_MS;
  return parsed;
}

function buildPiSkillsInjectCacheKey(
  skillsHome: string,
  selectedEntries: PiSkillEntry[],
  desiredSkillNames: string[] | undefined,
): string {
  const entriesPart = selectedEntries
    .map((entry) => `${entry.key}\n${entry.runtimeName}\n${entry.source}`)
    .sort()
    .join("\n---\n");
  const desiredPart = [...(desiredSkillNames ?? [])].sort().join("\n");
  const signature = createHash("sha256")
    .update(`${entriesPart}\n===\n${desiredPart}`)
    .digest("hex");
  return `${skillsHome}|${signature}`;
}

function normalizeReference(value: string): string {
  return value.trim().toLowerCase();
}

function referenceSlug(value: string): string {
  const normalized = normalizeReference(value);
  return normalized.split("/").pop() ?? normalized;
}

async function readLegacySkillCandidates(legacySkillsHome: string): Promise<LegacySkillCandidate[]> {
  const entries = await fs.readdir(legacySkillsHome, { withFileTypes: true }).catch(() => []);
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const candidates: LegacySkillCandidate[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const fullPath = path.join(legacySkillsHome, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (!stat?.isDirectory()) continue;

    const markerRaw = await fs.readFile(path.join(fullPath, ".papercompany-version"), "utf8").catch(() => null);
    let managedKey: string | null = null;
    if (markerRaw) {
      try {
        const parsed = JSON.parse(markerRaw) as { key?: unknown };
        managedKey = typeof parsed.key === "string" && parsed.key.trim().length > 0
          ? parsed.key
          : null;
      } catch {
        managedKey = null;
      }
    }

    candidates.push({
      runtimeName: entry.name,
      source: fullPath,
      managedKey,
    });
  }

  return candidates;
}

function findLegacySkillCandidate(
  reference: string,
  candidates: LegacySkillCandidate[],
): LegacySkillCandidate | null {
  const normalized = normalizeReference(reference);
  const slug = referenceSlug(reference);
  if (!normalized) return null;

  return (
    candidates.find((candidate) => normalizeReference(candidate.managedKey ?? "") === normalized) ??
    candidates.find((candidate) => normalizeReference(candidate.runtimeName) === normalized) ??
    candidates.find((candidate) => referenceSlug(candidate.managedKey ?? "") === slug) ??
    candidates.find((candidate) => normalizeReference(candidate.runtimeName) === slug) ??
    null
  );
}

function dedupeSelectedEntries(entries: PiSkillEntry[]): PiSkillEntry[] {
  const byRuntimeName = new Map<string, PiSkillEntry>();
  for (const entry of entries) {
    if (!byRuntimeName.has(entry.runtimeName)) byRuntimeName.set(entry.runtimeName, entry);
  }
  return Array.from(byRuntimeName.values());
}

async function removeStaleManagedSkillEntries(
  skillsHome: string,
  allowedSkillNames: Iterable<string>,
): Promise<string[]> {
  const allowed = new Set(Array.from(allowedSkillNames));
  const entries = await fs.readdir(skillsHome, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];

  for (const entry of entries) {
    if (allowed.has(entry.name)) continue;
    await fs.rm(path.join(skillsHome, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }

  return removed;
}

async function removeIncorrectManagedTarget(source: string, target: string): Promise<void> {
  const existing = await fs.lstat(target).catch(() => null);
  if (!existing) return;

  if (!existing.isSymbolicLink()) {
    await fs.rm(target, { recursive: true, force: true });
    return;
  }

  const linkedPath = await fs.readlink(target).catch(() => null);
  if (!linkedPath) {
    await fs.unlink(target);
    return;
  }

  const resolvedLinkedPath = path.resolve(path.dirname(target), linkedPath);
  if (resolvedLinkedPath !== source) {
    await fs.unlink(target);
  }
}

async function resolveSelectedEntries(
  skillsEntries: PiSkillEntry[],
  desiredSet: Set<string>,
  legacySkillsHome: string | undefined,
): Promise<{ selectedEntries: PiSkillEntry[]; missingDesiredSkills: string[] }> {
  const runtimeSelected = skillsEntries.filter((entry) => desiredSet.has(entry.key));
  const runtimeSelectedKeys = new Set(runtimeSelected.map((entry) => entry.key));
  const missingReferences = Array.from(desiredSet).filter((reference) => !runtimeSelectedKeys.has(reference));
  if (missingReferences.length === 0) {
    return { selectedEntries: dedupeSelectedEntries(runtimeSelected), missingDesiredSkills: [] };
  }

  const missingDesiredSkills: string[] = [];
  const fallbackSelected: PiSkillEntry[] = [];
  const legacyCandidates = legacySkillsHome ? await readLegacySkillCandidates(legacySkillsHome) : [];

  for (const reference of missingReferences) {
    const legacyMatch = findLegacySkillCandidate(reference, legacyCandidates);
    if (!legacyMatch) {
      missingDesiredSkills.push(reference);
      continue;
    }
    fallbackSelected.push({
      key: reference,
      runtimeName: legacyMatch.runtimeName,
      source: legacyMatch.source,
    });
  }

  return {
    selectedEntries: dedupeSelectedEntries([...runtimeSelected, ...fallbackSelected]),
    missingDesiredSkills,
  };
}

export async function ensurePiSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  skillsHome: string,
  skillsEntries: PiSkillEntry[],
  desiredSkillNames?: string[],
  options: { legacySkillsHome?: string } = {},
): Promise<void> {
  const desiredSet = new Set(desiredSkillNames ?? skillsEntries.map((entry) => entry.key));
  const { selectedEntries, missingDesiredSkills } = await resolveSelectedEntries(
    skillsEntries,
    desiredSet,
    options.legacySkillsHome,
  );

  const cacheKey = buildPiSkillsInjectCacheKey(skillsHome, selectedEntries, desiredSkillNames);
  const now = Date.now();
  const okUntil = piSkillsInjectOkUntil.get(cacheKey);
  if (okUntil !== undefined && okUntil > now && missingDesiredSkills.length === 0) return;

  await fs.mkdir(skillsHome, { recursive: true });
  const removedSkills = await removeStaleManagedSkillEntries(
    skillsHome,
    selectedEntries.map((entry) => entry.runtimeName),
  );
  for (const skillName of removedSkills) {
    await onLog(
      "stderr",
      `[paperclip] Removed stale Pi skill "${skillName}" from isolated skills dir ${skillsHome}\n`,
    );
  }

  let allInjected = missingDesiredSkills.length === 0;
  for (const reference of missingDesiredSkills) {
    await onLog(
      "stderr",
      `[paperclip] Desired Pi skill "${reference}" was not found in runtime entries or the legacy Pi skills dir; continuing without it\n`,
    );
  }

  for (const entry of selectedEntries) {
    const target = path.join(skillsHome, entry.runtimeName);

    try {
      await removeIncorrectManagedTarget(entry.source, target);
      const result = await ensurePaperclipSkillSymlink(entry.source, target);
      if (result === "skipped") continue;
      await onLog(
        "stderr",
        `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} Pi skill "${entry.runtimeName}" into ${skillsHome}\n`,
      );
    } catch (err) {
      allInjected = false;
      await onLog(
        "stderr",
        `[paperclip] Failed to inject Pi skill "${entry.runtimeName}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  if (allInjected) {
    piSkillsInjectOkUntil.set(cacheKey, Date.now() + resolveSkillsInjectTtlMs());
  }
}
