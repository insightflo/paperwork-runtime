import fs from "node:fs/promises";
import path from "node:path";
import {
  buildPaperclipRuntimeBrief, buildThinAdapterBaseEnv, createThrottledOutputActivityEmitter,
  inferOpenAiCompatibleBiller, joinPromptSections, renderTemplate,
  type AdapterExecutionContext, type AdapterExecutionResult, type ThinAdapterExecutionContext,
} from "@paperclipai/adapter-utils";
import { applyInstructionInjectionPolicy, clearInstructionInjectionDelivery, loadInstructionsWithInlinedReferences } from "@paperclipai/adapter-utils/instructions";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";
import { asNumber, asString, asStringArray, ensureAbsoluteDirectory, ensureCommandResolvable, parseJson, parseObject, runChildProcess, runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { parseCodexJsonl, isCodexUnknownSessionError } from "./parse.js";
import { prepareManagedCodexHome, resolveManagedCodexHomeDir } from "./codex-home.js";
import { codexFlavor } from "./codex-flavor.js";
import { sanitizeCodexLogLine, sanitizeCodexLogStream } from "../redaction.js";
import { ensureCodexSkillsInjected, readCodexRuntimeSkillEntries, resolveCodexDesiredSkillNames } from "./skills.js";

const DEFAULT_PROMPT_TEMPLATE =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work. Follow the Paperclip heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.";
const CODEX_ROLLOUT_NOISE_RE =
  /^\d{4}-\d{2}-\d{2}T[^\s]+\s+ERROR\s+codex_core::rollout::list:\s+state db missing rollout path for thread\s+[a-z0-9-]+$/i;

const stripCodexRolloutNoise = (text: string): string =>
  text.split(/\r?\n/).filter((part) => !part.trim() || !CODEX_ROLLOUT_NOISE_RE.test(part.trim())).join("\n");

const firstNonEmptyLine = (text: string): string =>
  text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";

export function resolveCodexAuthErrorCode(message: string | null | undefined): string | null {
  const normalized = (message ?? "").trim();
  if (!normalized || !/\b401\s+unauthorized\b|\bauth error:\s*401\b/i.test(normalized)) return null;
  const match = normalized.match(/\bauth error code:\s*([a-z0-9_]+)/i);
  if (match?.[1]) return `codex_auth_401_${match[1].toLowerCase()}`;
  return /\bauth error:\s*401\b/i.test(normalized) ? "codex_auth_401" : null;
}

function resolveCodexBilling(env: Record<string, string>): { billingType: "api" | "subscription"; biller: string } {
  const billingType = typeof env.OPENAI_API_KEY === "string" && env.OPENAI_API_KEY.trim().length > 0 ? "api" : "subscription";
  const compat = inferOpenAiCompatibleBiller(env, "openai");
  const biller = compat === "openrouter" ? "openrouter" : billingType === "subscription" ? "chatgpt" : compat ?? "openai";
  return { billingType, biller };
}

function buildSessionParams(sessionId: string, cwd: string, workspace: Record<string, unknown>) {
  const workspaceId = asString(workspace.workspaceId, "");
  const repoUrl = asString(workspace.repoUrl, "");
  const repoRef = asString(workspace.repoRef, "");
  return { sessionId, cwd, ...(workspaceId ? { workspaceId } : {}), ...(repoUrl ? { repoUrl } : {}), ...(repoRef ? { repoRef } : {}) };
}

async function buildStandalonePrompt(
  runId: string, cwd: string, agent: AdapterExecutionContext["agent"],
  config: Record<string, unknown>, context: Record<string, unknown>,
  sessionId: string | null, onLog: AdapterExecutionContext["onLog"],
) {
  const rawPath = asString(config.instructionsFilePath, "").trim();
  const resolvedPath = rawPath ? path.resolve(cwd, rawPath) : "";
  const instructionsDir = resolvedPath ? `${path.dirname(resolvedPath)}/` : "";
  let instructionsPrefix = "";
  if (resolvedPath) {
    try {
      const loaded = applyInstructionInjectionPolicy(await loadInstructionsWithInlinedReferences(resolvedPath), context);
      instructionsPrefix = `${loaded.content}\n\nThe above agent instructions were loaded from ${resolvedPath}. Resolve any relative file references from ${instructionsDir}.\n\n`;
      await onLog("stdout", `[paperclip] Loaded agent instructions file: ${resolvedPath}\n`);
      for (const included of loaded.includedPaths) await onLog("stdout", `[paperclip] Inlined referenced agent instructions file: ${included}\n`);
      for (const warning of loaded.warnings) await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
    } catch (err) {
      clearInstructionInjectionDelivery(context);
      await onLog("stdout", `[paperclip] Warning: could not read agent instructions file "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  const commandNotes = !resolvedPath ? [] : instructionsPrefix.length > 0
    ? [`Loaded agent instructions from ${resolvedPath}`, `Prepended instructions + path directive to stdin prompt (relative references from ${instructionsDir}).`]
    : [`Configured instructionsFilePath ${resolvedPath}, but file could not be read; continuing without injected instructions.`];
  const data = { agentId: agent.id, companyId: agent.companyId, runId, company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context };
  const renderedPrompt = renderTemplate(asString(config.promptTemplate, DEFAULT_PROMPT_TEMPLATE), data);
  const bootstrapTemplate = asString(config.bootstrapPromptTemplate, "");
  const renderedBootstrap = !sessionId && bootstrapTemplate.trim().length > 0 ? renderTemplate(bootstrapTemplate, data).trim() : "";
  const runtimeBrief = buildPaperclipRuntimeBrief(context);
  const prompt = joinPromptSections([instructionsPrefix, renderedBootstrap, runtimeBrief, renderedPrompt]);
  return {
    prompt, commandNotes,
    promptMetrics: {
      promptChars: prompt.length, instructionsChars: instructionsPrefix.length,
      bootstrapPromptChars: renderedBootstrap.length, sessionHandoffChars: runtimeBrief.length, heartbeatPromptChars: renderedPrompt.length,
    },
  };
}

export async function execute(ctx: ThinAdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken, preparedExecution, signal } = ctx;
  if (signal?.aborted) {
    return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "Execution aborted before start", clearSession: false };
  }
  const command = asString(config.command, "codex");
  const model = asString(config.model, "");
  const effort = asString(config.modelReasoningEffort, asString(config.reasoningEffort, ""));
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const extraArgs = asStringArray(config.extraArgs).length > 0 ? asStringArray(config.extraArgs) : asStringArray(config.args);
  const workspace = parseObject(context.paperclipWorkspace);

  const baseEnv = preparedExecution ? null : buildThinAdapterBaseEnv({ runId, agent, config, context, authToken });
  const cwd = preparedExecution ? preparedExecution.cwd : baseEnv!.cwdInfo.cwd;
  const runtimeEnv: Record<string, string> = preparedExecution ? { ...preparedExecution.env } : { ...baseEnv!.runtimeEnv };
  const redactedEnv: Record<string, string> = preparedExecution ? { ...preparedExecution.redactedEnv } : { ...baseEnv!.redactedEnv };

  let sessionId = preparedExecution ? preparedExecution.resumeSessionId : null;
  if (!preparedExecution) {
    const stored = codexFlavor.sessionCodec.deserialize(runtime.sessionParams) ?? parseObject(runtime.sessionParams);
    const storedId = asString(stored.sessionId, runtime.sessionId ?? "");
    const storedCwd = asString(stored.cwd, "");
    const matchesCwd = storedId.length > 0 && (storedCwd.length === 0 || path.resolve(storedCwd) === path.resolve(cwd));
    sessionId = matchesCwd ? storedId : null;
    if (storedId && !matchesCwd) {
      await onLog("stdout", `[paperclip] Codex session "${storedId}" was saved for cwd "${storedCwd}" and will not be resumed in "${cwd}".\n`);
    }
  }

  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  const envConfig = parseObject(config.env);
  for (const [k, v] of Object.entries(envConfig)) {
    if (k.startsWith("PAPERCLIP_TEST_") && typeof v === "string") runtimeEnv[k] = v;
  }
  const configuredCodexHome = typeof envConfig.CODEX_HOME === "string" && envConfig.CODEX_HOME.trim().length > 0 ? path.resolve(envConfig.CODEX_HOME.trim()) : null;
  const preparedManagedCodexHome = configuredCodexHome ? null : await prepareManagedCodexHome(process.env, onLog, agent.companyId);
  const effectiveCodexHome = configuredCodexHome ?? preparedManagedCodexHome ?? resolveManagedCodexHomeDir(process.env, agent.companyId);
  await fs.mkdir(effectiveCodexHome, { recursive: true });
  runtimeEnv.CODEX_HOME = effectiveCodexHome;
  redactedEnv.CODEX_HOME = effectiveCodexHome;

  if (!preparedExecution?.skillsDir) {
    const entries = await readCodexRuntimeSkillEntries(config);
    await ensureCodexSkillsInjected(onLog, {
      skillsHome: path.join(cwd, ".agents", "skills"),
      skillsEntries: entries,
      desiredSkillNames: preparedExecution?.desiredSkills ?? resolveCodexDesiredSkillNames(config, entries),
    });
  }
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const fallback = preparedExecution ? null : await buildStandalonePrompt(runId, cwd, agent, config, context, sessionId, onLog);
  const prompt = preparedExecution
    ? joinPromptSections([preparedExecution.systemPrompt ?? "", preparedExecution.prompt])
    : fallback!.prompt;
  const promptMetrics = preparedExecution?.promptMetrics ?? fallback?.promptMetrics ?? { promptChars: prompt.length };
  const commandNotes = preparedExecution?.commandNotes ?? fallback?.commandNotes ?? [];
  const args = codexFlavor.buildArgs({ command, prompt, resumeSessionId: sessionId, model, extraArgs, config, effort, maxTurns: asNumber(config.maxTurns, 0) });

  if (onMeta) {
    await onMeta({
      adapterType: "codex_local", command, cwd, commandNotes,
      commandArgs: args.map((v, idx) => (idx === args.length - 1 && v !== "-" ? `<prompt ${prompt.length} chars>` : v)),
      env: redactedEnv, prompt, promptMetrics, context,
    });
  }

  const seenSessionIds = new Set<string>();
  const emitSessionUpdate = async (line: string) => {
    const event = parseJson(line);
    if (!event || asString(event.type, "") !== "thread.started" || !ctx.onSessionUpdate) return;
    const reportedId = asString(event.thread_id, "").trim();
    if (!reportedId || seenSessionIds.has(reportedId)) return;
    seenSessionIds.add(reportedId);
    await ctx.onSessionUpdate({
      sessionId: reportedId, sessionParams: buildSessionParams(reportedId, cwd, workspace),
      sessionDisplayId: reportedId, source: "stdout", confidence: "provider_reported", observedAt: new Date().toISOString(),
    });
  };

  const emitActivity = createThrottledOutputActivityEmitter(ctx.onActivity);
  const sensitiveValues = [runtimeEnv.PAPERCLIP_API_KEY, authToken].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  let stdoutBuffer = "";
  const proc = await runChildProcess(runId, command, args, {
    cwd, env: runtimeEnv, stdin: prompt, timeoutSec, graceSec, fatalOnLogError: true,
    onSpawn: onSpawn || signal ? async (meta) => {
      if (signal) {
        queueMicrotask(() => {
          const tracked = runningProcesses.get(runId);
          if (tracked) terminateChildProcessWithEscalation(tracked.child, graceSec, { signal });
        });
      }
      await onSpawn?.(meta);
    } : undefined,
    onLog: async (stream, chunk) => {
      if (stream === "stdout") {
        await emitActivity("stdout").catch(() => {});
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) {
          await emitSessionUpdate(line);
          await onLog(stream, `${sanitizeCodexLogLine(line, sensitiveValues)}\n`);
        }
        return;
      }
      const cleaned = stripCodexRolloutNoise(chunk);
      if (!cleaned.trim()) return;
      await emitActivity("stderr").catch(() => {});
      await onLog(stream, cleaned);
    },
  });
  if (stdoutBuffer) await onLog("stdout", sanitizeCodexLogLine(stdoutBuffer, sensitiveValues));

  const cleanedStderr = stripCodexRolloutNoise(proc.stderr);
  const sanitizedStdout = sanitizeCodexLogStream(proc.stdout, sensitiveValues);
  const parsed = parseCodexJsonl(sanitizedStdout);
  if (proc.timedOut) {
    return { exitCode: proc.exitCode, signal: proc.signal, timedOut: true, errorMessage: `Timed out after ${timeoutSec}s`, clearSession: false };
  }

  const isSuccess = (proc.exitCode ?? 0) === 0;
  const isUnknownSession = Boolean(sessionId) && !isSuccess && isCodexUnknownSessionError(sanitizedStdout, proc.stderr);
  const { billingType, biller } = resolveCodexBilling(runtimeEnv);
  const resolvedSessionId = isUnknownSession ? null : (parsed.sessionId ?? sessionId ?? null);
  const fallbackError = (typeof parsed.errorMessage === "string" ? parsed.errorMessage.trim() : "") || firstNonEmptyLine(cleanedStderr) || `Codex exited with code ${proc.exitCode ?? -1}`;

  return {
    exitCode: proc.exitCode, signal: proc.signal, timedOut: false,
    errorMessage: isSuccess ? null : fallbackError,
    errorCode: isSuccess ? null : isUnknownSession ? "unknown_session" : resolveCodexAuthErrorCode(fallbackError),
    usage: parsed.usage, sessionId: resolvedSessionId,
    sessionParams: resolvedSessionId ? buildSessionParams(resolvedSessionId, cwd, workspace) : null,
    sessionDisplayId: resolvedSessionId, provider: "openai", biller, model, billingType, costUsd: null,
    resultJson: { stdout: sanitizedStdout, stderr: cleanedStderr }, summary: parsed.summary, clearSession: isUnknownSession,
  };
}
