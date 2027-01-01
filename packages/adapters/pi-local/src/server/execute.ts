import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  buildThinAdapterBaseEnv,
  createThrottledOutputActivityEmitter,
  type AdapterExecutionResult,
  type ThinAdapterExecutionContext,
} from "@paperwork/adapter-utils";
import { createProcessTreeTerminator, type PiProcessTreeShutdown } from "@paperwork/adapter-utils/process-tree-terminator";
import { createProcessOwnershipTracker } from "@paperwork/adapter-utils/process-tree-tracker";
import { asNumber, asString, asStringArray, appendWithCap, ensureAbsoluteDirectory, ensureCommandResolvable, runChildProcess } from "@paperwork/adapter-utils/server-utils";
import { BROAD_SCAN_SCOPE_ENV, buildBroadScanScopeEnvValue } from "./broad-scan-tool-call-guard.js";
import { awaitPiChildProcessOrFuseSettlement } from "./execute-child-settlement.js";
import {
  buildPiExecutionResult,
  buildPiRuntimeResourceArgs,
  buildSessionPath,
  buildStandalonePiPrompt,
  hrElapsedMs,
  isPiLifecycleEventType,
  parseModelId,
  parseModelProvider,
  resolvePiBiller,
  stdoutChunkHasLifecycleEvent,
} from "./execute-runtime-utils.js";
import { isPiUnknownSessionError, parsePiJsonl } from "./parse.js";
import { buildPiPerCallTimeFuseNotice } from "./per-call-time-fuse-notice.js";
import { resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";
import { DEFAULT_PI_BASE_TOOLS, piFlavor } from "./pi-flavor.js";
import { resolvePiRunHarnessExtensionPath, shouldEnablePiRunHarness } from "./run-harness-extension.js";
import { cleanupSpillDirectory, createSpillDirectory } from "./tool-output-spill-store.js";
import { resolvePiIsolatedSkillsDir, resolvePiSessionsDir, resolvePiSkillsDir, usePiIsolatedSkillsDir } from "./runtime-paths.js";
import { PiTurnLoopGuard, resolvePiMaxTurns, type PiTurnLoopGuardAbort } from "./turn-loop-guard.js";

export { buildPiRuntimeResourceArgs } from "./execute-runtime-utils.js";

const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes", "on"]);

function isTruthyEnvFlag(env: Record<string, string | undefined>, primary: string, legacy: string): boolean {
  const raw = env[primary]?.trim() ? env[primary] : env[legacy];
  return raw !== undefined && TRUTHY_ENV_VALUES.has(raw.trim().toLowerCase());
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function shouldUseEphemeralSession(input: {
  resumeSessionId: string | null;
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  env: Record<string, string | undefined>;
}): boolean {
  if (input.resumeSessionId) return false;
  if (input.config.ephemeralSession === true) return true;
  if (input.context.ephemeralSession === true || input.context.freshSessionOnly === true) return true;
  const isWorkflowStep =
    hasNonEmptyString(input.context.workflowStepRunId) ||
    hasNonEmptyString(input.context.workflowRunId) ||
    hasNonEmptyString(input.context.workflowStepId) ||
    hasNonEmptyString(input.context.stepId);
  return isWorkflowStep && isTruthyEnvFlag(input.env, "PAPERWORK_PI_STATELESS_ONE_SHOT", "PAPERCLIP_PI_STATELESS_ONE_SHOT");
}

export async function execute(ctx: ThinAdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onActivity, onMeta, onSpawn, authToken, preparedExecution, signal, onStdinReady } = ctx;
  const emitOutputActivity = createThrottledOutputActivityEmitter(onActivity);
  const executeStartedAt = process.hrtime.bigint();
  const timing: Record<string, number> = {};

  const command = asString(config.command, "pi");
  const model = asString(config.model, "").trim();
  const thinking = asString(config.thinking, "").trim();
  const provider = parseModelProvider(model);
  const modelId = parseModelId(model);
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);

  const baseEnv = preparedExecution ? null : buildThinAdapterBaseEnv({ runId, agent, config, context, authToken });
  const cwd = preparedExecution?.cwd ?? baseEnv!.cwdInfo.cwd;
  const runtimeEnv = preparedExecution?.env ?? baseEnv!.runtimeEnv;
  const redactedEnv = preparedExecution?.redactedEnv ?? baseEnv!.redactedEnv;
  const piBiller = resolvePiBiller(runtimeEnv, provider);

  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  let resumeSessionId = preparedExecution?.resumeSessionId ?? null;
  if (!preparedExecution) {
    const params = piFlavor.sessionCodec.deserialize(runtime.sessionParams) ?? {};
    const storedId = asString(params.sessionId, runtime.sessionId ?? "");
    const storedCwd = asString(params.cwd, "");
    const cwdMatch = storedId.length > 0 && (storedCwd.length === 0 || path.resolve(storedCwd) === path.resolve(cwd));
    if (storedId && !cwdMatch) {
      await onLog("stdout", `[paperclip] Pi session "${storedId}" was saved for cwd "${storedCwd}" and will not be resumed in "${cwd}".\n`);
    }
    resumeSessionId = cwdMatch ? storedId : null;
  }
  const ephemeralSession = shouldUseEphemeralSession({
    resumeSessionId,
    config,
    context,
    env: runtimeEnv,
  });
  let sessionFile: string | null = null;
  if (!ephemeralSession) {
    const sessionsDir = resolvePiSessionsDir(config);
    await fs.mkdir(sessionsDir, { recursive: true });
    sessionFile = resumeSessionId || buildSessionPath(sessionsDir, agent.id, new Date().toISOString());
    if (!resumeSessionId) {
      await fs.writeFile(sessionFile, "", { flag: "wx" }).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      });
    }
  }

  const skillsDir = preparedExecution?.skillsDir ?? (usePiIsolatedSkillsDir(config) ? resolvePiIsolatedSkillsDir(config, agent.id) : resolvePiSkillsDir(config));
  const standalonePrompt = preparedExecution ? null : buildStandalonePiPrompt({ ctx, resumeSessionId });
  const userPrompt = preparedExecution?.prompt ?? standalonePrompt?.userPrompt ?? "";
  const systemPromptExtension = preparedExecution?.systemPrompt ?? standalonePrompt?.systemPromptExtension ?? "";
  const promptMetrics = preparedExecution?.promptMetrics ?? standalonePrompt?.promptMetrics ?? { promptChars: userPrompt.length };
  const commandNotes = preparedExecution?.commandNotes ?? [];

  if (signal?.aborted) {
    return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "Pi execution aborted before spawn", errorCode: "aborted", clearSession: false };
  }

  const configuredExtraArgs = asStringArray(config.extraArgs);
  const runHarnessActive = shouldEnablePiRunHarness(runtimeEnv);
  const runHarnessExtraArgs = runHarnessActive ? ["--extension", resolvePiRunHarnessExtensionPath()] : [];
  const extraArgs = [
    ...buildPiRuntimeResourceArgs(),
    ...runHarnessExtraArgs,
    ...(configuredExtraArgs.length > 0 ? configuredExtraArgs : asStringArray(config.args)),
  ];
  const guardPolicy = preparedExecution?.guardPolicy;
  const fuseConfig = guardPolicy?.perCallTimeFuse ?? resolvePiPerCallTimeFuseConfig(config);
  const fuseNotice = buildPiPerCallTimeFuseNotice(fuseConfig);
  const sentPrompt = userPrompt ? `${userPrompt}\n\n${fuseNotice}` : userPrompt;
  const sentPromptMetrics = { ...promptMetrics, promptChars: sentPrompt.length };
  const maxTurns = guardPolicy?.maxTurns ?? resolvePiMaxTurns(config);
  const turnLoopGuard = new PiTurnLoopGuard({
    maxTurns,
    ...(guardPolicy?.wrapUpTurn !== undefined ? { wrapUpTurn: guardPolicy.wrapUpTurn } : {}),
    ...(guardPolicy?.repeatLimit !== undefined ? { repeatLimit: guardPolicy.repeatLimit } : {}),
    timeFuse: fuseConfig,
  });

  const promptId = randomUUID();
  const spillRequested = process.env.PAPERWORK_PI_TOOL_SPILL !== "0";
  const tools = spillRequested || runHarnessActive
    ? [
      ...DEFAULT_PI_BASE_TOOLS,
      ...(spillRequested ? ["read_spill"] : []),
      ...(runHarnessActive ? ["harness_route", "harness_fanout"] : []),
    ]
    : undefined;
  const args = piFlavor.buildArgs({ command, prompt: sentPrompt, resumeSessionId, model, effort: thinking, maxTurns, extraArgs, config, provider, modelId, thinking, systemPromptExtension, skillsDir, sessionFile, ...(tools ? { tools } : {}) });
  await onMeta?.({ adapterType: "pi_local", command, cwd, commandNotes, commandArgs: args, env: redactedEnv, prompt: sentPrompt, promptMetrics: sentPromptMetrics, context });

  let stdoutBuffer = "";
  const capturedOutput = { stdout: "", stderr: "" };
  let turnLoopAbort: PiTurnLoopGuardAbort | null = null;
  let releaseStdin = () => {};
  const stdinRelease = new Promise<void>((resolve) => { releaseStdin = resolve; });
  let promptRejection: string | null = null;
  let writeStdinChunk: ((chunk: string) => boolean) | null = null;
  let childPid: number | null = null;
  let childStartedAtMs: number | null = null;
  const ownershipTrackerRef: { current: ReturnType<typeof createProcessOwnershipTracker> | null } = { current: null };
  let observeFuseAbort = () => {};
  const fuseAbortObserved = new Promise<void>((resolve) => { observeFuseAbort = resolve; });
  const terminateAttemptProcessTree = createProcessTreeTerminator({
    pid: () => childPid, graceSec, shutdownHardBoundMs: fuseConfig.shutdownHardBoundMs, onLog,
    rootStartedAtMs: () => childStartedAtMs, ownership: () => ownershipTrackerRef.current?.snapshot() ?? null,
  });

  const spawnStart = process.hrtime.bigint();
  const releaseStdinNow = () => { if (timing.settledMs === undefined) timing.settledMs = hrElapsedMs(spawnStart); releaseStdin(); };
  const handleRpcLine = async (line: string): Promise<void> => {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { return; }
    if (timing.firstEventMs === undefined) timing.firstEventMs = hrElapsedMs(spawnStart);
    if (parsed.type === "response" && parsed.id === promptId && parsed.command === "prompt" && parsed.success === false) {
      const err = parsed.error as { message?: unknown } | string | undefined;
      promptRejection = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : "Pi rejected the prompt command";
      releaseStdin();
    } else if (parsed.type === "agent_settled" || (parsed.type === "auto_retry_end" && parsed.success !== true)) {
      releaseStdinNow();
    }
    if (onActivity && isPiLifecycleEventType(parsed.type)) await onActivity(parsed.type);
    if (turnLoopAbort) return;
    const action = turnLoopGuard.observeLine(line);
    if (!action) return;
    if (action.type === "steer") writeStdinChunk?.(`${JSON.stringify({ type: "prompt", message: action.message })}\n`);
    else { turnLoopAbort = action.abort; writeStdinChunk?.(`${JSON.stringify({ type: "abort", id: randomUUID() })}\n`); }
  };

  const bufferedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
    await emitOutputActivity(`${stream}_chunk`, stream === "stdout" && stdoutChunkHasLifecycleEvent(chunk));
    capturedOutput[stream] = appendWithCap(capturedOutput[stream], chunk);
    if (stream === "stderr") { await onLog(stream, chunk); return; }
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() || "";
    for (const line of lines) {
      if (!line) continue;
      await handleRpcLine(line);
      await onLog(stream, `${line}\n`);
    }
  };

  turnLoopGuard.beginAttempt(runId, (abort) => {
    if (!turnLoopAbort) turnLoopAbort = abort;
    writeStdinChunk?.(`${JSON.stringify({ type: "abort", id: randomUUID() })}\n`);
    terminateAttemptProcessTree.start();
    observeFuseAbort();
  });
  const onAbortSignal = () => {
    writeStdinChunk?.(`${JSON.stringify({ type: "abort", id: randomUUID() })}\n`);
    terminateAttemptProcessTree.start();
  };
  signal?.addEventListener("abort", onAbortSignal, { once: true });

  let proc: Awaited<ReturnType<typeof runChildProcess>>;
  let processTreeShutdown: PiProcessTreeShutdown | null = null;
  const spillDir = spillRequested ? createSpillDirectory() : null;
  // [broad-scan pre-exec] Serialize the scope for the in-child tool_call guard using the
  // exact server bypass rule (runtime-broad-scan-context.ts:68-71). Bypassed runs omit
  // PAPERWORK_BROAD_SCAN_SCOPE_JSON entirely — including any inherited ambient copy — so
  // the pre-execution guard stays inactive and the post-hoc hook remains authoritative.
  const broadScanScopeJson = buildBroadScanScopeEnvValue(context);
  const { [BROAD_SCAN_SCOPE_ENV]: _inheritedBroadScanScope, ...childEnvBase } = runtimeEnv;
  const childEnv: Record<string, string> = {
    ...childEnvBase,
    ...(spillDir ? { PAPERWORK_PI_SPILL_DIR: spillDir } : {}),
    ...(broadScanScopeJson !== null ? { [BROAD_SCAN_SCOPE_ENV]: broadScanScopeJson } : {}),
  };
  try {
    const childPromise = runChildProcess(runId, command, args, {
      cwd, env: childEnv, timeoutSec, graceSec, fatalOnLogError: true,
      onSpawn: async (meta) => {
        childPid = meta.pid;
        const startMs = Date.parse(meta.startedAt);
        childStartedAtMs = Number.isFinite(startMs) ? startMs : null;
        if (process.platform !== "win32") {
          ownershipTrackerRef.current = createProcessOwnershipTracker({ pid: meta.pid, rootStartedAtMs: childStartedAtMs, rootPgid: meta.pid, pollIntervalMs: fuseConfig.ownershipPollMs });
          ownershipTrackerRef.current.start();
        }
        timing.spawnMs = hrElapsedMs(spawnStart);
        await onSpawn?.(meta);
      },
      onLog: bufferedOnLog,
      stdin: `${JSON.stringify({ type: "prompt", id: promptId, message: sentPrompt })}\n`,
      stdinRelease,
      stdinOnReady: (write) => { writeStdinChunk = write; onStdinReady?.(write); },
    });
    proc = await awaitPiChildProcessOrFuseSettlement({
      childPromise, fuseAbort: fuseAbortObserved, settleShutdown: () => terminateAttemptProcessTree.settle(),
      pid: () => childPid, startedAtMs: () => childStartedAtMs, output: () => ({ ...capturedOutput }),
    });
  } finally {
    writeStdinChunk = null;
    signal?.removeEventListener("abort", onAbortSignal);
    turnLoopGuard.endAttempt();
    releaseStdin();
    releaseStdin = () => {};
    processTreeShutdown = await terminateAttemptProcessTree.settle();
    ownershipTrackerRef.current?.stop();
    cleanupSpillDirectory(spillDir);
  }
  timing.exitMs = hrElapsedMs(spawnStart);
  if (stdoutBuffer) await onLog("stdout", stdoutBuffer);

  const parseStart = process.hrtime.bigint();
  const parsed = parsePiJsonl(proc.stdout);
  const observedTurnLoopAbort = turnLoopAbort as PiTurnLoopGuardAbort | null;
  if (promptRejection) parsed.errors.push(promptRejection);
  if (observedTurnLoopAbort) parsed.errors.push(observedTurnLoopAbort.message);
  timing.parseMs = hrElapsedMs(parseStart);
  timing.totalMs = hrElapsedMs(executeStartedAt);
  await onLog("stderr", `${JSON.stringify({ type: "pi-local-timing", ...timing })}\n`).catch(() => {});

  const unknownSession = Boolean(resumeSessionId) && !observedTurnLoopAbort && !proc.timedOut && ((proc.exitCode ?? 0) !== 0 || Boolean(proc.signal) || parsed.errors.length > 0) && isPiUnknownSessionError(proc.stdout, proc.stderr);
  const result = buildPiExecutionResult({ proc, parsed, turnLoopAbort: observedTurnLoopAbort, processTreeShutdown, sessionFile: sessionFile ?? "", cwd, timeoutSec, provider, biller: piBiller, model, unknownSession });
  if (ephemeralSession) {
    return { ...result, sessionId: null, sessionParams: null, sessionDisplayId: null };
  }
  return result;
}
