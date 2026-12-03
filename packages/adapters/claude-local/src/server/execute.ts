import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildPaperclipRuntimeBrief,
  createThrottledOutputActivityEmitter,
  joinPromptSections,
  renderTemplate,
  type AdapterExecutionContext,
  type AdapterExecutionResult,
  type ThinAdapterExecutionContext,
} from "@paperclipai/adapter-utils";
import { terminateChildProcessWithEscalation } from "@paperclipai/adapter-utils/child-process-termination";
import { asBoolean, asNumber, asString, parseJson, parseObject, runChildProcess, runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { buildClaudeArgs, buildClaudeVisionDelegationBrief } from "./claude-flavor.js";
import { detectClaudeLoginRequired, isClaudeUnknownSessionError, parseClaudeStreamJson } from "./parse.js";
import { createClaudeSessionReporter, isClaudeApiOverloaded, readApiErrorStatus, toClaudeAdapterResult, type ClaudeSessionContext } from "./result-mapping.js";
import {
  buildClaudeRuntimeConfig,
  buildSkillsDir,
  clearStalePyenvShimLock,
  prepareClaudeInstructionsFile,
  resolveClaudeBillingType,
  resolveStandalonePlanningDisallowedTools,
} from "./runtime-config.js";

const DEFAULT_PROMPT_TEMPLATE =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work. Follow the Paperclip heartbeat procedure exactly. Use the local runtime from the PAPERCLIP_API_URL environment variable as the only API base URL, and include Authorization: Bearer $PAPERCLIP_API_KEY when the key is present. Never use https://runtime.paperclip.ai or any other legacy remote runtime during a local Papercompany heartbeat. For assignments, call GET $PAPERCLIP_API_URL/api/agents/me/inbox-lite first. Fall back only to GET $PAPERCLIP_API_URL/api/companies/{{agent.companyId}}/issues?assigneeAgentId={{agent.id}}&status=todo,in_progress,blocked when you need full issue objects. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. Never claim work by PATCHing an issue to in_progress; only POST $PAPERCLIP_API_URL/api/issues/{issueId}/checkout may move work into in_progress. Do not invent alternate completion routes such as mark-done; use PATCH $PAPERCLIP_API_URL/api/issues/{issueId} with {\"status\":\"done\",\"comment\":\"what changed and why\"} for done updates, PATCH with {\"status\":\"blocked\",\"comment\":\"blocker details\"} for blocked updates, and POST $PAPERCLIP_API_URL/api/issues/{issueId}/release only to give work back. If no assignments are returned from the local runtime, exit the heartbeat.";

function buildStandalonePrompt(ctx: ThinAdapterExecutionContext, resumeSessionId: string | null) {
  const { runId, agent, config, context } = ctx;
  const templateData = { agentId: agent.id, companyId: agent.companyId, runId, company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context };
  const renderedPrompt = renderTemplate(asString(config.promptTemplate, DEFAULT_PROMPT_TEMPLATE), templateData);
  const bootstrapTemplate = asString(config.bootstrapPromptTemplate, "");
  const renderedBootstrap = !resumeSessionId && bootstrapTemplate.trim().length > 0 ? renderTemplate(bootstrapTemplate, templateData).trim() : "";
  const runtimeBrief = buildPaperclipRuntimeBrief(context);
  const visionBrief = buildClaudeVisionDelegationBrief({ visionCommand: asString(config.visionCommand, "").trim(), visionModel: asString(config.visionModel, "").trim() });
  const prompt = joinPromptSections([renderedBootstrap, runtimeBrief, visionBrief, renderedPrompt]);
  return {
    prompt,
    promptMetrics: {
      promptChars: prompt.length,
      bootstrapPromptChars: renderedBootstrap.length,
      sessionHandoffChars: runtimeBrief.length,
      visionDelegationPromptChars: visionBrief.length,
      heartbeatPromptChars: renderedPrompt.length,
    },
  };
}

export async function runClaudeLogin(input: {
  runId: string;
  agent: AdapterExecutionContext["agent"];
  config: Record<string, unknown>;
  context?: Record<string, unknown>;
  authToken?: string;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}) {
  const onLog = input.onLog ?? (async () => {});
  const runtime = await buildClaudeRuntimeConfig({ runId: input.runId, agent: input.agent, config: input.config, context: input.context ?? {}, authToken: input.authToken });
  const proc = await runChildProcess(input.runId, runtime.command, ["login"], { cwd: runtime.cwd, env: runtime.env, timeoutSec: runtime.timeoutSec, graceSec: runtime.graceSec, onLog });
  const loginMeta = detectClaudeLoginRequired({ parsed: null, stdout: proc.stdout, stderr: proc.stderr });
  return { exitCode: proc.exitCode, signal: proc.signal, timedOut: proc.timedOut, stdout: proc.stdout, stderr: proc.stderr, loginUrl: loginMeta.loginUrl };
}

export async function execute(ctx: ThinAdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onMeta, onSpawn, authToken, preparedExecution } = ctx;
  const model = asString(config.model, "");
  const effort = asString(config.effort, "");
  const chrome = asBoolean(config.chrome, false);
  const maxTurns = asNumber(config.maxTurnsPerRun, 0);
  const dangerouslySkipPermissions = asBoolean(config.dangerouslySkipPermissions, config.dangerouslySkipPermissions !== false);

  const runtimeConfig = await buildClaudeRuntimeConfig({ runId, agent, config, context, authToken, preparedExecution });
  const { command, cwd, env, redactedEnv, timeoutSec, graceSec, extraArgs } = runtimeConfig;
  const workspace = parseObject(context.paperclipWorkspace);
  const sessionContext: ClaudeSessionContext = {
    cwd,
    workspaceId: asString(workspace.workspaceId, "") || null,
    workspaceRepoUrl: asString(workspace.repoUrl, "") || null,
    workspaceRepoRef: asString(workspace.repoRef, "") || null,
  };
  const billingType = resolveClaudeBillingType(env);
  await clearStalePyenvShimLock({ env, onLog });

  const runtimeSessionParams = parseObject(runtime.sessionParams);
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  let resumeSessionId = preparedExecution ? preparedExecution.resumeSessionId : null;
  if (!preparedExecution) {
    const canResume = runtimeSessionId.length > 0 && (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(cwd));
    resumeSessionId = canResume ? runtimeSessionId : null;
    if (runtimeSessionId && !canResume) {
      await onLog("stdout", `[paperclip] Claude session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${cwd}".\n`);
    }
  }

  const skillsDir = preparedExecution?.skillsDir ?? (await buildSkillsDir(config));
  const cleanupDirs = new Set<string>(preparedExecution?.skillsDir ? [] : [skillsDir]);
  try {
    const rawInstructionsPath = asString(config.instructionsFilePath, "").trim();
    const resolvedInstructionsPath = rawInstructionsPath ? path.resolve(cwd, rawInstructionsPath) : "";
    const commandNotes = preparedExecution?.commandNotes
      ? [...preparedExecution.commandNotes]
      : resolvedInstructionsPath ? [`Injected agent instructions via --append-system-prompt-file ${resolvedInstructionsPath} (with path directive appended)`] : [];
    const disallowedTools = preparedExecution ? (preparedExecution.disallowedTools ?? []) : resolveStandalonePlanningDisallowedTools(config, context);
    if (!preparedExecution && disallowedTools.length > 0) {
      commandNotes.push(`Director/mission-owner planning run tool restriction: --disallowedTools ${disallowedTools.join(",")}`);
    }

    let instructionsScratchDir = skillsDir;
    if (preparedExecution?.skillsDir && preparedExecution.systemPrompt) {
      instructionsScratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-claude-inst-"));
      cleanupDirs.add(instructionsScratchDir);
    }
    const effectiveInstructionsFilePath = await prepareClaudeInstructionsFile({
      instructionsFilePath: resolvedInstructionsPath, preparedSystemPrompt: preparedExecution?.systemPrompt,
      context, skillsDir: instructionsScratchDir, onLog, commandNotes,
    });
    const { prompt, promptMetrics } = preparedExecution
      ? { prompt: preparedExecution.prompt, promptMetrics: preparedExecution.promptMetrics ?? { promptChars: preparedExecution.prompt.length } }
      : buildStandalonePrompt(ctx, resumeSessionId);

    const args = buildClaudeArgs({
      resumeSessionId, model, effort, maxTurns, dangerouslySkipPermissions, chrome,
      instructionsFilePath: effectiveInstructionsFilePath, disallowedTools, skillsDir, extraArgs,
    });
    if (onMeta) {
      await onMeta({ adapterType: "claude_local", command, cwd, commandArgs: args, commandNotes, env: redactedEnv, prompt, promptMetrics, context });
    }

    const emitActivity = createThrottledOutputActivityEmitter(ctx.onActivity);
    const sessionReporter = createClaudeSessionReporter({ onSessionUpdate: ctx.onSessionUpdate, sessionContext });
    let stdoutBuffer = "";
    const proc = await runChildProcess(runId, command, args, {
      cwd, env, stdin: prompt, timeoutSec, graceSec, fatalOnLogError: true,
      onSpawn: async (meta) => {
        if (ctx.signal) {
          queueMicrotask(() => {
            const tracked = runningProcesses.get(runId);
            if (tracked) terminateChildProcessWithEscalation(tracked.child, tracked.graceSec, { signal: ctx.signal });
          });
        }
        if (onSpawn) await onSpawn(meta);
      },
      onLog: async (stream, chunk) => {
        await emitActivity(stream).catch(() => {});
        if (stream !== "stdout") return onLog(stream, chunk);
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) {
          await sessionReporter.onStdoutLine(line);
          await onLog(stream, `${line}\n`);
        }
      },
    });
    if (stdoutBuffer) {
      await sessionReporter.onStdoutLine(stdoutBuffer);
      await onLog("stdout", stdoutBuffer);
    }

    const parsedStream = parseClaudeStreamJson(proc.stdout);
    const parsed = parsedStream.resultJson ?? parseJson(proc.stdout);
    const attempt = { proc, parsedStream, parsed };
    if (resumeSessionId && !proc.timedOut && (proc.exitCode ?? 0) !== 0 && parsed && isClaudeUnknownSessionError(parsed)) {
      const unknown = toClaudeAdapterResult({ attempt, timeoutSec, sessionContext, model, billingType, fallbackSessionId: null, clearSessionOnMissingSession: true });
      return { ...unknown, errorCode: "unknown_session" };
    }
    const baseResult = toClaudeAdapterResult({ attempt, timeoutSec, sessionContext, model, billingType, fallbackSessionId: runtimeSessionId || runtime.sessionId });
    if (!proc.timedOut && isClaudeApiOverloaded(parsed) && baseResult.errorCode !== "claude_auth_required") {
      const httpStatus = readApiErrorStatus(parsed ?? {});
      return { ...baseResult, errorCode: "provider_overloaded", errorMeta: { ...(baseResult.errorMeta ?? {}), ...(httpStatus != null ? { httpStatus } : {}) } };
    }
    return baseResult;
  } finally {
    await Promise.all(Array.from(cleanupDirs).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})));
  }
}
