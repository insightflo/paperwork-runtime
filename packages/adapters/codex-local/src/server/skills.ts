import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterSkillContext } from "@paperclipai/adapter-utils";
import {
  buildProviderNativeSkillSnapshot,
  ensurePaperclipSkillSymlink,
  readPaperclipRuntimeSkillEntries,
  resolvePaperclipDesiredSkillNames,
  syncProviderNativeSkills,
} from "@paperclipai/adapter-utils/server-utils";
import { pathExists } from "./codex-home.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

function adapterType() {
  return "codex-local";
}

export async function listCodexSkills(ctx: AdapterSkillContext) {
  return buildProviderNativeSkillSnapshot({
    adapterType: adapterType(),
    config: ctx.config,
    moduleDir: __moduleDir,
    locationLabel: "$CODEX_HOME/skills or .codex/skills",
  });
}

export async function syncCodexSkills(ctx: AdapterSkillContext, desiredSkills: string[]) {
  await syncProviderNativeSkills({
    adapterType: adapterType(),
    config: ctx.config,
    moduleDir: __moduleDir,
    desiredSkills,
  });
  return listCodexSkills(ctx);
}

export function resolveCodexDesiredSkillNames(
  config: Record<string, unknown>,
  availableEntries: Array<{ key: string; required?: boolean }>,
) {
  return resolvePaperclipDesiredSkillNames(config, availableEntries);
}

export async function readCodexRuntimeSkillEntries(config: Record<string, unknown>) {
  return readPaperclipRuntimeSkillEntries(config, __moduleDir);
}

async function isLikelyPaperclipRepoRoot(candidate: string): Promise<boolean> {
  const checks = await Promise.all([
    pathExists(path.join(candidate, "pnpm-workspace.yaml")),
    pathExists(path.join(candidate, "package.json")),
    pathExists(path.join(candidate, "server")),
    pathExists(path.join(candidate, "packages", "adapter-utils")),
  ]);
  return checks.every(Boolean);
}

async function isLikelyPaperclipRuntimeSkillPath(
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

async function pruneBrokenUnavailablePaperclipSkillSymlinks(
  skillsHome: string,
  allowedSkillNames: Iterable<string>,
  onLog: AdapterExecutionContext["onLog"],
) {
  const allowed = new Set(Array.from(allowedSkillNames));
  const entries = await fs.readdir(skillsHome, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (allowed.has(entry.name) || !entry.isSymbolicLink()) continue;
    const target = path.join(skillsHome, entry.name);
    const linkedPath = await fs.readlink(target).catch(() => null);
    if (!linkedPath) continue;
    const resolvedLinkedPath = path.resolve(path.dirname(target), linkedPath);
    if (await pathExists(resolvedLinkedPath)) continue;
    if (!(await isLikelyPaperclipRuntimeSkillPath(resolvedLinkedPath, entry.name, { requireSkillMarkdown: false }))) {
      continue;
    }
    await fs.unlink(target).catch(() => {});
    await onLog("stdout", `[paperclip] Removed stale Codex skill "${entry.name}" from ${skillsHome}\n`);
  }
}

export type EnsureCodexSkillsInjectedOptions = {
  skillsHome?: string;
  skillsEntries?: Array<{ key: string; runtimeName: string; source: string }>;
  desiredSkillNames?: string[];
  linkSkill?: (source: string, target: string) => Promise<void>;
};

export async function ensureCodexSkillsInjected(
  onLog: AdapterExecutionContext["onLog"],
  options: EnsureCodexSkillsInjectedOptions = {},
) {
  const allSkillsEntries = options.skillsEntries ?? (await readPaperclipRuntimeSkillEntries({}, __moduleDir));
  const desiredSet = new Set(options.desiredSkillNames ?? allSkillsEntries.map((entry) => entry.key));
  const skillsEntries = allSkillsEntries.filter((entry) => desiredSet.has(entry.key));
  if (skillsEntries.length === 0) return;

  const skillsHome = options.skillsHome ?? path.join(process.cwd(), ".agents", "skills");
  await fs.mkdir(skillsHome, { recursive: true });
  const linkSkill = options.linkSkill;
  const seenRuntimeNames = new Set<string>();
  const uniqueSkillsEntries = skillsEntries.filter((entry) => {
    if (seenRuntimeNames.has(entry.runtimeName)) return false;
    seenRuntimeNames.add(entry.runtimeName);
    return true;
  });
  const injectionLogs = await Promise.all(
    uniqueSkillsEntries.map(async (entry) => {
      const target = path.join(skillsHome, entry.runtimeName);
      const logs: Array<{ stream: "stdout" | "stderr"; chunk: string }> = [];
      try {
        const existing = await fs.lstat(target).catch(() => null);
        if (existing?.isSymbolicLink()) {
          const linkedPath = await fs.readlink(target).catch(() => null);
          const resolvedLinkedPath = linkedPath ? path.resolve(path.dirname(target), linkedPath) : null;
          if (resolvedLinkedPath === entry.source) return logs;
          if (resolvedLinkedPath && (await isLikelyPaperclipRuntimeSkillPath(resolvedLinkedPath, entry.runtimeName))) {
            await fs.unlink(target);
            if (linkSkill) await linkSkill(entry.source, target);
            else await fs.symlink(entry.source, target);
            logs.push({ stream: "stdout", chunk: `[paperclip] Repaired Codex skill "${entry.runtimeName}" into ${skillsHome}\n` });
            return logs;
          }
        }
        const result = await ensurePaperclipSkillSymlink(entry.source, target, linkSkill);
        if (result !== "skipped") {
          logs.push({
            stream: "stdout",
            chunk: `[paperclip] ${result === "repaired" ? "Repaired" : "Injected"} Codex skill "${entry.runtimeName}" into ${skillsHome}\n`,
          });
        }
      } catch (err) {
        logs.push({
          stream: "stderr",
          chunk: `[paperclip] Failed to inject Codex skill "${entry.key}" into ${skillsHome}: ${err instanceof Error ? err.message : String(err)}\n`,
        });
      }
      return logs;
    }),
  );
  for (const entryLogs of injectionLogs) {
    for (const message of entryLogs) await onLog(message.stream, message.chunk);
  }
  await pruneBrokenUnavailablePaperclipSkillSymlinks(
    skillsHome,
    uniqueSkillsEntries.map((entry) => entry.runtimeName),
    onLog,
  );
}
