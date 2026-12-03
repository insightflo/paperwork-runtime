import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildThinAdapterBaseEnv, stripReservedDriverArgs, type AdapterExecutionContext, type PreparedAdapterExecution } from "@paperclipai/adapter-utils";
import { applyInstructionInjectionPolicy, clearInstructionInjectionDelivery, loadInstructionsWithInlinedReferences } from "@paperclipai/adapter-utils/instructions";
import { asBoolean, asNumber, asString, asStringArray, ensureAbsoluteDirectory, ensureCommandResolvable, parseObject, readPaperclipRuntimeSkillEntries } from "@paperclipai/adapter-utils/server-utils";
import { CLAUDE_RESERVED_ARGS } from "./claude-flavor.js";
import { resolveClaudeDesiredSkillNames } from "./skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLANNING_DISALLOWED_TOOLS = ["WebSearch", "WebFetch", "Task"];

export interface ClaudeExecutionInput {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  authToken?: string;
  preparedExecution?: PreparedAdapterExecution;
}

export interface ClaudeRuntimeConfig {
  command: string;
  cwd: string;
  env: Record<string, string>;
  redactedEnv: Record<string, string>;
  timeoutSec: number;
  graceSec: number;
  extraArgs: string[];
}

export function resolveClaudeBillingType(env: Record<string, string>): "api" | "subscription" {
  return typeof env.ANTHROPIC_API_KEY === "string" && env.ANTHROPIC_API_KEY.trim().length > 0 ? "api" : "subscription";
}

export async function clearStalePyenvShimLock(input: {
  env: Record<string, string>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  nowMs?: number;
}): Promise<void> {
  const disable = input.env.PAPERCLIP_DISABLE_PYENV_SHIM_LOCK_PREFLIGHT?.trim();
  if (disable === "1" || disable === "true") return;
  const rawStaleMs = Number(input.env.PAPERCLIP_PYENV_SHIM_LOCK_STALE_MS ?? "90000");
  const staleMs = Number.isFinite(rawStaleMs) && rawStaleMs >= 0 ? rawStaleMs : 90000;
  const pyenvRoot = input.env.PYENV_ROOT?.trim();
  const lockPath = pyenvRoot
    ? path.join(pyenvRoot, "shims", ".pyenv-shim")
    : path.join(input.env.HOME?.trim() || os.homedir(), ".pyenv", "shims", ".pyenv-shim");
  try {
    const stat = await fs.stat(lockPath);
    const ageMs = (input.nowMs ?? Date.now()) - stat.mtimeMs;
    if (ageMs < staleMs) return;
    await fs.rm(lockPath, { force: true });
    await input.onLog("stderr", `[paperclip] Removed stale pyenv shim lock before Claude launch: ${lockPath} ageMs=${Math.round(ageMs)}\n`);
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code) : "";
    if (code === "ENOENT") return;
    await input.onLog("stderr", `[paperclip] Warning: pyenv shim lock preflight failed for ${lockPath}: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

/** Create a tmpdir with `.claude/skills/` symlinks so `--add-dir` registers Paperclip skills. */
export async function buildSkillsDir(config: Record<string, unknown>): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-skills-"));
  const target = path.join(tmp, ".claude", "skills");
  await fs.mkdir(target, { recursive: true });
  const available = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desired = new Set(resolveClaudeDesiredSkillNames(config, available));
  for (const entry of available) {
    if (desired.has(entry.key)) await fs.symlink(entry.source, path.join(target, entry.runtimeName));
  }
  return tmp;
}

export function resolveStandalonePlanningDisallowedTools(config: Record<string, unknown>, context: Record<string, unknown>): string[] {
  if (asBoolean(config.planningRunToolRestrictions, true) !== true) return [];
  const manifestCtx = parseObject(parseObject(parseObject(context.paperclipStepInputManifest).inputs).missionOwnerPlanningContext);
  const directCtx = parseObject(context.paperclipMissionOwnerPlanningContext);
  if (manifestCtx.available !== true && Object.keys(directCtx).length === 0) return [];
  const configured = asStringArray(config.planningRunDisallowedTools).map((t) => t.trim()).filter(Boolean);
  return Array.from(new Set(configured.length > 0 ? configured : DEFAULT_PLANNING_DISALLOWED_TOOLS));
}

export async function buildClaudeRuntimeConfig(input: ClaudeExecutionInput): Promise<ClaudeRuntimeConfig> {
  const { runId, agent, config, context, authToken, preparedExecution } = input;
  const command = asString(config.command, "claude");
  const agentConfigDir = asString(config.claudeConfigDir, "") || process.env.PAPERCLIP_AGENT_CLAUDE_CONFIG_DIR || "";
  const extraRaw = asStringArray(config.extraArgs);
  const extraArgs = stripReservedDriverArgs(extraRaw.length > 0 ? extraRaw : asStringArray(config.args), CLAUDE_RESERVED_ARGS);
  const envConfig = parseObject(config.env);
  const extraEnv: Record<string, string> = {};
  if (agentConfigDir) extraEnv.CLAUDE_CONFIG_DIR = agentConfigDir;
  for (const key of ["PAPERCLIP_PYENV_SHIM_LOCK_STALE_MS", "PAPERCLIP_DISABLE_PYENV_SHIM_LOCK_PREFLIGHT"] as const) {
    if (typeof envConfig[key] === "string") extraEnv[key] = envConfig[key];
  }
  const resolved = preparedExecution
    ? { cwd: preparedExecution.cwd, env: { ...preparedExecution.env, ...extraEnv }, redactedEnv: { ...preparedExecution.redactedEnv, ...extraEnv } }
    : (() => {
        const base = buildThinAdapterBaseEnv({ runId, agent, config, context, authToken, extraEnv });
        return { cwd: base.cwdInfo.cwd, env: base.runtimeEnv, redactedEnv: base.redactedEnv };
      })();
  await ensureAbsoluteDirectory(resolved.cwd, { createIfMissing: true });
  await ensureCommandResolvable(command, resolved.cwd, resolved.env);
  return { command, cwd: resolved.cwd, env: resolved.env, redactedEnv: resolved.redactedEnv, timeoutSec: asNumber(config.timeoutSec, 0), graceSec: asNumber(config.graceSec, 20), extraArgs };
}

export async function prepareClaudeInstructionsFile(input: {
  instructionsFilePath: string;
  preparedSystemPrompt?: string;
  context: Record<string, unknown>;
  skillsDir: string;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  commandNotes: string[];
}): Promise<string | undefined> {
  const combinedPath = path.join(input.skillsDir, "agent-instructions.md");
  if (input.preparedSystemPrompt !== undefined) {
    if (!input.preparedSystemPrompt) return undefined;
    await fs.writeFile(combinedPath, input.preparedSystemPrompt, "utf-8");
    return combinedPath;
  }
  if (!input.instructionsFilePath) return undefined;
  try {
    const loaded = applyInstructionInjectionPolicy(await loadInstructionsWithInlinedReferences(input.instructionsFilePath), input.context);
    const directive = `\nThe above agent instructions were loaded from ${input.instructionsFilePath}. Resolve any relative file references from ${path.dirname(input.instructionsFilePath)}/.`;
    await fs.writeFile(combinedPath, loaded.content + directive, "utf-8");
    await input.onLog("stderr", `[paperclip] Loaded agent instructions file: ${input.instructionsFilePath}\n`);
    for (const included of loaded.includedPaths) await input.onLog("stderr", `[paperclip] Inlined referenced agent instructions file: ${included}\n`);
    for (const warning of loaded.warnings) await input.onLog("stderr", `[paperclip] Warning: ${warning}\n`);
    return combinedPath;
  } catch (err) {
    clearInstructionInjectionDelivery(input.context);
    const idx = input.commandNotes.findIndex((note) => note.startsWith("Injected agent instructions"));
    if (idx >= 0) input.commandNotes.splice(idx, 1);
    input.commandNotes.push(`Instructions file ${input.instructionsFilePath} could not be read; continuing without it.`);
    await input.onLog("stderr", `[paperclip] Warning: could not read agent instructions file "${input.instructionsFilePath}": ${err instanceof Error ? err.message : String(err)}\n`);
    return undefined;
  }
}
