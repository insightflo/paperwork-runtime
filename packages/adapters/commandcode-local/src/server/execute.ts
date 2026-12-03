import path from "node:path";
import {
  buildPaperclipRuntimeBrief, inferOpenAiCompatibleBiller, joinPromptSections, renderTemplate,
  wrapOnLogWithThrottledActivity, type AdapterExecutionContext, type AdapterExecutionResult,
  type ThinAdapterExecutionContext,
} from "@paperclipai/adapter-utils";
import { applyInstructionInjectionPolicy, clearInstructionInjectionDelivery, loadInstructionsWithInlinedReferences } from "@paperclipai/adapter-utils/instructions";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";
import { asNumber, asString, ensureAbsoluteDirectory, ensureCommandResolvable, runChildProcess, runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { commandcodeFlavor } from "./commandcode-flavor.js";
import { ensureCommandCodeRunAdditionalDirectories } from "./settings.js";
import { isCommandCodeUnknownSessionError, parseCommandCodeJsonl, type ParsedCommandCodeOutput } from "./parse.js";
import { extractRunEndRecovery, extractRunTailRecovery } from "./parse-recovery.js";
import { buildCommandCodeRunEnv, resolveEffectiveCwd, resolveExtraArgs, sanitizeCommandCodeExtraArgs } from "./env.js";
import { classifyOutcome, resolveErrorMessage, type Outcome } from "./outcome.js";

const DEFAULT_HEARTBEAT_PROMPT =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work. Follow the Paperclip heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.";

const firstNonEmptyLine = (text: string): string =>
  text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";

const parseModelProvider = (model: string | null): string | null =>
  model && model.includes("/") ? model.slice(0, model.indexOf("/")).trim() || null : null;

async function buildStandalonePrompt(
  runId: string, cwd: string, agent: AdapterExecutionContext["agent"],
  config: Record<string, unknown>, context: Record<string, unknown>,
  resumeId: string, onLog: AdapterExecutionContext["onLog"],
) {
  const rawPath = asString(config.instructionsFilePath, "").trim();
  const resolvedPath = rawPath ? path.resolve(cwd, rawPath) : "";
  const commandNotes: string[] = [];
  let instructionsText = "";
  if (resolvedPath) {
    try {
      const loaded = applyInstructionInjectionPolicy(await loadInstructionsWithInlinedReferences(resolvedPath), context);
      instructionsText = loaded.content;
      commandNotes.push(`Loaded agent instructions from ${resolvedPath}`);
      await onLog("stdout", `[paperclip] Loaded agent instructions file: ${resolvedPath}\n`);
      for (const included of loaded.includedPaths) await onLog("stdout", `[paperclip] Inlined referenced agent instructions file: ${included}\n`);
      for (const warning of loaded.warnings) await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
    } catch (err) {
      clearInstructionInjectionDelivery(context);
      commandNotes.push(`Instructions file ${resolvedPath} could not be read; continuing without it.`);
      await onLog("stdout", `[paperclip] Warning: could not read agent instructions file "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
  const data = { agentId: agent.id, companyId: agent.companyId, runId, company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context };
  const renderedInstructions = instructionsText ? renderTemplate(instructionsText, data) : "";
  const bootstrapTemplate = asString(config.bootstrapPromptTemplate, "");
  const renderedBootstrap = !resumeId && bootstrapTemplate.trim().length > 0 ? renderTemplate(bootstrapTemplate, data).trim() : "";
  const runtimeBrief = buildPaperclipRuntimeBrief(context);
  const renderedHeartbeat = renderTemplate(asString(config.promptTemplate, DEFAULT_HEARTBEAT_PROMPT), data);
  const prompt = joinPromptSections([renderedInstructions, renderedBootstrap, runtimeBrief, renderedHeartbeat]);
  return {
    prompt, commandNotes,
    promptMetrics: {
      instructionsChars: renderedInstructions.length, promptChars: prompt.length,
      bootstrapPromptChars: renderedBootstrap.length, sessionHandoffChars: runtimeBrief.length, heartbeatPromptChars: renderedHeartbeat.length,
    },
  };
}

function buildExecutionResult(
  proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string },
  parsed: ParsedCommandCodeOutput,
  outcome: Outcome,
  opts: { cwd: string; resumeId: string; timeoutSec: number; provider: string | null; biller: string; model: string; clearSession: boolean; unknownSession?: boolean },
): AdapterExecutionResult {
  if (proc.timedOut) {
    return { exitCode: proc.exitCode, signal: proc.signal, timedOut: true, errorMessage: `Timed out after ${opts.timeoutSec}s`, clearSession: opts.clearSession };
  }
  const resolvedSessionId = opts.clearSession ? null : (parsed.sessionId ?? (opts.resumeId || null));
  const rawExitCode = proc.exitCode;
  const reportedExitCode = outcome.isFailure && !proc.signal && (rawExitCode === null || rawExitCode === 0) ? 1 : rawExitCode;
  const outputDiagnostics = outcome.kind === "missing_result" ? (parsed.diagnostics ?? null) : null;
  return {
    exitCode: reportedExitCode, signal: proc.signal, timedOut: false,
    errorMessage: resolveErrorMessage(outcome, { parsedError: parsed.errors[0] ?? null, stderrLine: firstNonEmptyLine(proc.stderr), rawExitCode }),
    errorCode: opts.unknownSession ? "unknown_session" : outcome.errorCode,
    errorMeta: outputDiagnostics ? { reason: "commandcode_missing_result", outputDiagnostics } : undefined,
    usage: { inputTokens: parsed.usage.inputTokens, outputTokens: parsed.usage.outputTokens, cachedInputTokens: parsed.usage.cachedInputTokens },
    sessionId: resolvedSessionId, sessionParams: resolvedSessionId ? { sessionId: resolvedSessionId, cwd: opts.cwd } : null,
    sessionDisplayId: resolvedSessionId, provider: opts.provider, biller: opts.biller, model: opts.model || null, billingType: "unknown",
    costUsd: parsed.costUsd,
    resultJson: { stdout: proc.stdout, stderr: proc.stderr, ...(outputDiagnostics ? { outputDiagnostics } : {}) },
    summary: parsed.finalMessage ?? (parsed.messages.join("\n\n").trim() || null),
    clearSession: opts.clearSession,
  };
}

export async function execute(ctx: ThinAdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken, preparedExecution, signal } = ctx;
  if (signal?.aborted) {
    return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "Execution aborted before start", clearSession: false };
  }
  const command = asString(config.command, "cmd");
  const model = asString(config.model, "").trim();
  const effort = asString(config.effort, asString(config.modelReasoningEffort, "")).trim();
  const maxTurns = asNumber(config.maxTurns, 0);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);

  const sanitized = sanitizeCommandCodeExtraArgs(resolveExtraArgs(config));
  if (sanitized.dropped.length > 0) {
    await onLog("stderr", `[paperclip] Dropped reserved Command Code flag(s) from extraArgs to protect enforced output, automation, model, max-turns, resume, and session settings: ${sanitized.dropped.join(" ")}\n`);
  }

  let cwd: string;
  let runtimeEnv: Record<string, string>;
  let redactedEnv: Record<string, string>;
  let resumeId = "";
  if (preparedExecution) {
    cwd = preparedExecution.cwd;
    runtimeEnv = { ...preparedExecution.env };
    redactedEnv = { ...preparedExecution.redactedEnv };
    resumeId = preparedExecution.resumeSessionId ?? "";
  } else {
    const workspace = resolveEffectiveCwd(config, context);
    cwd = workspace.cwd;
    ({ runtimeEnv, redactedEnv } = buildCommandCodeRunEnv({ runId, agent, config, context, authToken, workspace }));
    const stored = commandcodeFlavor.sessionCodec.deserialize(runtime.sessionParams) ?? {};
    const runtimeSessionId = asString(stored.sessionId, asString(runtime.sessionId, ""));
    const runtimeSessionCwd = asString(stored.cwd, "");
    const matchesCwd = runtimeSessionId.length > 0 && (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(cwd));
    resumeId = matchesCwd ? runtimeSessionId : "";
    if (runtimeSessionId && !matchesCwd) {
      await onLog("stdout", `[paperclip] Command Code session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${cwd}".\n`);
    }
  }

  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  // --add-dir is a no-op in `-p` mode: grant out-of-workspace reads via settings before spawn.
  await ensureCommandCodeRunAdditionalDirectories({ config, cwd, onLog });
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const fallback = preparedExecution ? null : await buildStandalonePrompt(runId, cwd, agent, config, context, resumeId, onLog);
  const prompt = preparedExecution
    ? joinPromptSections([preparedExecution.systemPrompt ?? "", preparedExecution.prompt])
    : fallback!.prompt;
  const commandNotes = preparedExecution?.commandNotes ?? fallback?.commandNotes ?? [];
  const promptMetrics = preparedExecution?.promptMetrics ?? fallback?.promptMetrics ?? { promptChars: prompt.length };
  const args = commandcodeFlavor.buildArgs({ command, prompt, resumeSessionId: resumeId || null, model, effort, maxTurns, extraArgs: sanitized.args, config });

  if (onMeta) {
    await onMeta({ adapterType: "commandcode_local", command, cwd, commandNotes, commandArgs: args, env: redactedEnv, prompt, promptMetrics, context });
  }

  const proc = await runChildProcess(runId, command, args, {
    cwd, env: runtimeEnv, timeoutSec, graceSec, fatalOnLogError: true,
    onSpawn: onSpawn || signal ? async (meta) => {
      if (signal) {
        queueMicrotask(() => {
          const tracked = runningProcesses.get(runId);
          if (tracked) terminateChildProcessWithEscalation(tracked.child, graceSec, { signal });
        });
      }
      await onSpawn?.(meta);
    } : undefined,
    onLog: wrapOnLogWithThrottledActivity(onLog, ctx.onActivity),
  });

  const parsed = parseCommandCodeJsonl(proc.stdout);
  let outcome = classifyOutcome(parsed, proc.exitCode);
  if (outcome.kind === "missing_result") {
    const recovery = extractRunEndRecovery(proc.stdout);
    const tail = recovery.recovered ? recovery : extractRunTailRecovery(proc.stdout);
    if (tail.recovered) {
      const recoverySource = recovery.recovered ? "complete run_end frame" : "turn_end + final message_end tail";
      if (tail.finalMessage !== null) {
        parsed.finalMessage = tail.finalMessage;
        parsed.messages.push(tail.finalMessage);
      }
      await onLog("stdout", `[paperclip] Command Code result line missing; recovered final outcome from the ${recoverySource} (stopReason=${tail.stopReason ?? "unknown"}).\n`);
      parsed.subtype = "success";
      parsed.stopReason = tail.stopReason;
      if (tail.sessionId) parsed.sessionId = tail.sessionId;
      if (tail.usage) parsed.usage = tail.usage;
      outcome = classifyOutcome(parsed, proc.exitCode);
    }
  }

  const provider = parseModelProvider(model || null);
  const biller = inferOpenAiCompatibleBiller(runtimeEnv, null) ?? provider ?? "commandcode";
  const unknownSession = Boolean(resumeId) && !proc.timedOut && outcome.isFailure && isCommandCodeUnknownSessionError(proc.stdout, proc.stderr);
  return buildExecutionResult(proc, parsed, outcome, { cwd, resumeId, timeoutSec, provider, biller, model, clearSession: unknownSession, unknownSession });
}
