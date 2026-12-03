import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ensurePaperclipSkillSymlink,
  resolvePaperclipDesiredSkillNames,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";

const DEFAULT_SKILLS_INJECT_TTL_MS = 600_000;
const skillMaterializeOkUntil = new Map<string, number>();

export type SkillMaterializerLogFn = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
export interface MaterializeIsolatedSkillsInput {
  skillsHome: string;
  skillEntries: PaperclipSkillEntry[];
  desiredSkillNames?: string[];
  legacySkillsHome?: string;
  removeStale?: boolean;
  pruneBrokenOnly?: boolean;
  logStream?: "stdout" | "stderr";
  onLog?: SkillMaterializerLogFn;
  linkSkill?: (source: string, target: string) => Promise<void>;
}
export interface MaterializeIsolatedSkillsResult {
  skillsDir: string;
  injected: string[];
  repaired: string[];
  removed: string[];
  missing: string[];
}

export function resetSkillMaterializerCacheForTests(): void {
  skillMaterializeOkUntil.clear();
}

export function resolveDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: PaperclipSkillEntry[],
): string[] {
  return resolvePaperclipDesiredSkillNames(config, availableEntries);
}

function resolveSkillsTtlMs(): number {
  const raw = process.env.PAPERCLIP_PI_SKILLS_INJECT_TTL_MS;
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_SKILLS_INJECT_TTL_MS;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SKILLS_INJECT_TTL_MS;
}

async function pathExists(candidate: string): Promise<boolean> {
  return fs.access(candidate).then(() => true, () => false);
}

export async function isLikelyPaperclipRepoRoot(candidate: string): Promise<boolean> {
  const checks = await Promise.all([
    pathExists(path.join(candidate, "pnpm-workspace.yaml")),
    pathExists(path.join(candidate, "package.json")),
    pathExists(path.join(candidate, "server")),
    pathExists(path.join(candidate, "packages", "adapter-utils")),
  ]);
  return checks.every(Boolean);
}

export async function isLikelyPaperclipRuntimeSkillPath(
  candidate: string,
  skillName: string,
  options: { requireSkillMarkdown?: boolean } = {},
): Promise<boolean> {
  if (path.basename(candidate) !== skillName) return false;
  const skillsRoot = path.dirname(candidate);
  if (path.basename(skillsRoot) !== "skills") return false;
  if (options.requireSkillMarkdown !== false && !(await pathExists(path.join(candidate, "SKILL.md")))) {
    return false;
  }
  let cursor = path.dirname(skillsRoot);
  for (let depth = 0; depth < 6; depth += 1) {
    if (await isLikelyPaperclipRepoRoot(cursor)) return true;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return false;
}

export async function pruneBrokenPaperclipSkillSymlinks(
  skillsHome: string,
  allowedSkillNames: Iterable<string>,
  onLog?: SkillMaterializerLogFn,
): Promise<string[]> {
  const allowed = new Set(Array.from(allowedSkillNames));
  const entries = await fs.readdir(skillsHome, { withFileTypes: true }).catch(() => []);
  const removed: string[] = [];
  for (const entry of entries) {
    if (allowed.has(entry.name) || !entry.isSymbolicLink()) continue;
    const target = path.join(skillsHome, entry.name);
    const linkedPath = await fs.readlink(target).catch(() => null);
    if (!linkedPath) continue;
    const resolved = path.resolve(path.dirname(target), linkedPath);
    if (await pathExists(resolved)) continue;
    if (!(await isLikelyPaperclipRuntimeSkillPath(resolved, entry.name, { requireSkillMarkdown: false }))) continue;
    await fs.unlink(target).catch(() => {});
    removed.push(entry.name);
    await onLog?.("stdout", `[paperclip] Removed stale skill "${entry.name}" from ${skillsHome}\n`);
  }
  return removed;
}

async function resolveSelectedEntries(
  entries: PaperclipSkillEntry[],
  desiredSet: Set<string>,
  legacySkillsHome?: string,
): Promise<{ selected: PaperclipSkillEntry[]; missing: string[] }> {
  const byRuntime = new Map<string, PaperclipSkillEntry>();
  const matchedKeys = new Set<string>();
  for (const entry of entries) {
    if (!desiredSet.has(entry.key)) continue;
    matchedKeys.add(entry.key);
    if (!byRuntime.has(entry.runtimeName)) byRuntime.set(entry.runtimeName, entry);
  }
  const missingRefs = Array.from(desiredSet).filter((ref) => !matchedKeys.has(ref));
  if (missingRefs.length === 0 || !legacySkillsHome) {
    return { selected: Array.from(byRuntime.values()), missing: missingRefs };
  }
  const legacyEntries = await fs.readdir(legacySkillsHome, { withFileTypes: true }).catch(() => []);
  const missing: string[] = [];
  for (const ref of missingRefs) {
    const slug = ref.trim().toLowerCase().split("/").pop() ?? ref.trim().toLowerCase();
    const match = legacyEntries.find((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name.toLowerCase() === slug);
    const source = match ? path.join(legacySkillsHome, match.name) : null;
    const isDir = source ? await fs.stat(source).then((s) => s.isDirectory(), () => false) : false;
    if (!match || !source || !isDir) {
      missing.push(ref);
      continue;
    }
    if (!byRuntime.has(match.name)) byRuntime.set(match.name, { key: ref, runtimeName: match.name, source });
  }
  return { selected: Array.from(byRuntime.values()), missing };
}

function buildCacheKey(skillsHome: string, selected: PaperclipSkillEntry[], desired?: string[]): string {
  const entriesPart = selected.map((e) => `${e.key}\n${e.runtimeName}\n${e.source}`).sort().join("\n---\n");
  const desiredPart = [...(desired ?? [])].sort().join("\n");
  return `${skillsHome}|${createHash("sha256").update(`${entriesPart}\n===\n${desiredPart}`).digest("hex")}`;
}

/** Materialize desired runtime skill symlinks into an isolated or workspace skills directory. */
export async function materializeIsolatedSkillsDir(
  input: MaterializeIsolatedSkillsInput,
): Promise<MaterializeIsolatedSkillsResult> {
  const desiredSet = new Set(input.desiredSkillNames ?? input.skillEntries.map((e) => e.key));
  const { selected, missing } = await resolveSelectedEntries(input.skillEntries, desiredSet, input.legacySkillsHome);
  const cacheKey = buildCacheKey(input.skillsHome, selected, input.desiredSkillNames);
  const okUntil = skillMaterializeOkUntil.get(cacheKey);
  if (okUntil !== undefined && okUntil > Date.now() && missing.length === 0 && !input.linkSkill) {
    return { skillsDir: input.skillsHome, injected: [], repaired: [], removed: [], missing: [] };
  }

  await fs.mkdir(input.skillsHome, { recursive: true });
  const stream = input.logStream ?? "stderr";
  const removed: string[] = [];
  if (input.removeStale) {
    const allowed = new Set(selected.map((e) => e.runtimeName));
    const existing = await fs.readdir(input.skillsHome, { withFileTypes: true }).catch(() => []);
    for (const entry of existing) {
      if (allowed.has(entry.name)) continue;
      await fs.rm(path.join(input.skillsHome, entry.name), { recursive: true, force: true });
      removed.push(entry.name);
      await input.onLog?.(stream, `[paperclip] Removed stale skill "${entry.name}" from isolated skills dir ${input.skillsHome}\n`);
    }
  }

  let allOk = missing.length === 0;
  for (const ref of missing) {
    await input.onLog?.(stream, `[paperclip] Desired skill "${ref}" was not found; continuing without it\n`);
  }

  const injected: string[] = [];
  const repaired: string[] = [];
  for (const entry of selected) {
    const target = path.join(input.skillsHome, entry.runtimeName);
    try {
      const result = await ensurePaperclipSkillSymlink(entry.source, target, input.linkSkill);
      if (result === "created") injected.push(entry.runtimeName);
      if (result === "repaired") repaired.push(entry.runtimeName);
      if (result !== "skipped") {
        await input.onLog?.(stream, `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} skill "${entry.runtimeName}" into ${input.skillsHome}\n`);
      }
    } catch (err) {
      allOk = false;
      await input.onLog?.("stderr", `[paperclip] Failed to inject skill "${entry.runtimeName}" into ${input.skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  if (input.pruneBrokenOnly) {
    removed.push(...await pruneBrokenPaperclipSkillSymlinks(input.skillsHome, selected.map((e) => e.runtimeName), input.onLog));
  }
  if (allOk && !input.linkSkill) skillMaterializeOkUntil.set(cacheKey, Date.now() + resolveSkillsTtlMs());
  return { skillsDir: input.skillsHome, injected, repaired, removed, missing };
}

/** Create an ephemeral temporary directory with materialized skill symlinks (e.g. Claude `--add-dir`). */
export async function createEphemeralSkillsDir(input: {
  skillEntries: PaperclipSkillEntry[];
  desiredSkillNames?: string[];
  adapterSubdir?: string;
  prefix?: string;
}): Promise<{ rootDir: string; skillsDir: string; cleanup: () => Promise<void> }> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), input.prefix ?? "paperclip-skills-"));
  const skillsDir = input.adapterSubdir ? path.join(rootDir, input.adapterSubdir, "skills") : rootDir;
  await materializeIsolatedSkillsDir({ skillsHome: skillsDir, skillEntries: input.skillEntries, desiredSkillNames: input.desiredSkillNames });
  return {
    rootDir,
    skillsDir,
    cleanup: async () => { await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {}); },
  };
}
