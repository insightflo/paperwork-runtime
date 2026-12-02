import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderTemplate, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  applyInstructionInjectionPolicy,
  clearInstructionInjectionDelivery,
  instructionInjectionRequiresSameSession,
  loadInstructionsWithInlinedReferences,
} from "@paperclipai/adapter-utils/instructions";
import {
  asString, asNumber, asStringArray, parseObject,
  appendWithCap,
  buildPaperclipEnv,
  buildPaperclipExecutionEnv,
  redactEnvForLogs,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  ensurePathInEnv,
  readPaperclipRuntimeSkillEntries,
  resolvePaperclipDesiredSkillNames,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import { buildPiPerCallTimeFuseErrorMeta, PI_PER_CALL_TIME_FUSE_ERROR_CODE, resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";
import { createPiProcessTreeTerminator, type PiProcessTreeShutdown } from "./process-tree-terminator.js";
import { createPiProcessOwnershipTracker } from "./process-tree-tracker.js";
import { awaitPiChildProcessOrFuseSettlement } from "./execute-child-settlement.js";
import { isPiUnknownSessionError, parsePiJsonl } from "./parse.js";
import { buildPiUserPrompt } from "./prompt-sections.js";
import { piFlavor } from "./pi-flavor.js";
import { ensurePiModelConfiguredAndAvailable } from "./models.js";
import { ensurePiSkillsInjected } from "./isolated-skills.js";
import {
  resolvePiIsolatedSkillsDir,
  resolvePiSessionsDir,
  resolvePiSkillsDir,
  usePiIsolatedSkillsDir,
} from "./runtime-paths.js";
import {
  startOperatorInterruptPolling,
} from "./operator-interrupt.js";
import { runPiRetryAttempt } from "./retry-start-result.js";
import {
  hasTurnBudgetContinuationCheckpoint,
  resolvePiSessionForExecution,
  turnBudgetContinuationUnknownSessionResult,
} from "./turn-budget-continuation.js";
import {
  PiTurnLoopGuard,
  resolvePiMaxTurns,
  type PiTurnLoopGuardAbort,
} from "./turn-loop-guard.js";
import {
  buildRateLimitGateKey,
  computeRateLimitBackoffMs,
  detectPiRateLimit1302,
  parseRetryAfterMs,
  recordProviderRateLimitCooldown,
  reserveProviderRateLimitSlot,
  resolvePiRateLimitBackoffConfig,
} from "./rate-limit-backoff.js";

import {
  buildPiRuntimeResourceArgs,
  firstNonEmptyLine,
  parseModelId,
  parseModelProvider,
  resolveOperatorInterruptPollMs,
  resolvePiBiller,
  sleepForMs,
  hrElapsedMs,
} from "./execute-runtime-utils.js";

export { buildPiRuntimeResourceArgs } from "./execute-runtime-utils.js";
export { ensurePiSkillsInjected, resetPiSkillsInjectCacheForTests } from "./isolated-skills.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));

async function ensureSessionsDir(sessionsDir: string): Promise<string> {
  await fs.mkdir(sessionsDir, { recursive: true });
  return sessionsDir;
}

// Phase-0 observability: wall-clock ms for the main execute() phases. Written
// once per run as a single JSON line on the stderr log stream (display only —
// never parsed by control code). Fields the structure cannot measure are
// omitted rather than approximated as 0.
type PiLocalTiming = {
  skillsInjectMs?: number; modelCheckMs?: number; modelCacheHit?: boolean; sessionResolveMs?: number;
  promptAssembleMs?: number; spawnMs?: number; firstEventMs?: number; settledMs?: number;
  exitMs?: number; parseMs?: number; totalMs?: number; rateLimitRetries?: number; rateLimitWaitMs?: number;
};

function buildSessionPath(sessionsDir: string, agentId: string, timestamp: string): string {
  const safeTimestamp = timestamp.replace(/[:.]/g, "-");
  return path.join(sessionsDir, `${safeTimestamp}-${agentId}.jsonl`);
}

function stdoutChunkHasLifecycleEvent(chunk: string): boolean {
  for (const line of chunk.split("\n")) {
    if (!line.includes('"type"')) continue;
    try {
      const eventType = (JSON.parse(line) as { type?: unknown }).type;
      if (eventType === "turn_start" || eventType === "turn_end"
        || eventType === "tool_execution_start" || eventType === "tool_execution_end") return true;
    } catch {}
  }
  return false;
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onActivity, onMeta, onSpawn, authToken } = ctx;
  let lastOutputActivityMs = 0;
  const emitOutputActivity = async (signal: string, suppress = false) => {
    if (!onActivity || suppress) return;
    const nowMs = Date.now();
    if (nowMs - lastOutputActivityMs < 5_000) return;
    lastOutputActivityMs = nowMs;
    await onActivity(signal);
  };

  const executeStartedAt = process.hrtime.bigint();
  const timing: PiLocalTiming = {};

  const promptTemplate = asString(
    config.promptTemplate,
    "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work. Follow the Paperclip heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.",
  );
  const command = asString(config.command, "pi");
  const model = asString(config.model, "").trim();
  const thinking = asString(config.thinking, "").trim();

  // Parse model into provider and model id
  const provider = parseModelProvider(model);
  const modelId = parseModelId(model);

  const workspaceContext = parseObject(context.paperclipWorkspace);
  const workspaceCwd = asString(workspaceContext.cwd, "");
  const workspaceSource = asString(workspaceContext.source, "");
  const workspaceId = asString(workspaceContext.workspaceId, "");
  const workspaceRepoUrl = asString(workspaceContext.repoUrl, "");
  const workspaceRepoRef = asString(workspaceContext.repoRef, "");
  const agentHome = asString(workspaceContext.agentHome, "");
  const workspaceHints = Array.isArray(context.paperclipWorkspaces)
    ? context.paperclipWorkspaces.filter(
        (value): value is Record<string, unknown> => typeof value === "object" && value !== null,
      )
    : [];
  const configuredCwd = asString(config.cwd, "");
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || process.cwd();
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });

  const sessionsDir = resolvePiSessionsDir(config);
  const legacySkillsDir = resolvePiSkillsDir(config);
  const isolatedSkillsEnabled = usePiIsolatedSkillsDir(config);
  const skillsDir = isolatedSkillsEnabled
    ? resolvePiIsolatedSkillsDir(config, agent.id)
    : legacySkillsDir;
  await ensureSessionsDir(sessionsDir);

  // Inject skills
  const piSkillEntries = await readPaperclipRuntimeSkillEntries(config, __moduleDir);
  const desiredPiSkillNames = resolvePaperclipDesiredSkillNames(config, piSkillEntries);
  const skillsInjectStart = process.hrtime.bigint();
  if (isolatedSkillsEnabled) {
    await ensurePiSkillsInjected(onLog, skillsDir, piSkillEntries, desiredPiSkillNames, {
      legacySkillsHome: legacySkillsDir,
    });
  } else {
    await onLog(
      "stderr",
      `[paperclip] PAPERWORK_PI_ISOLATED_SKILLS is disabled; using legacy Pi skills dir ${legacySkillsDir} without managed injection\n`,
    );
  }
  timing.skillsInjectMs = hrElapsedMs(skillsInjectStart);

  // Build environment
  const envConfig = parseObject(config.env);
  const env: Record<string, string> = { ...buildPaperclipEnv(agent, { context }) };
  env.PAPERCLIP_RUN_ID = runId;
  
  const wakeTaskId =
    (typeof context.taskId === "string" && context.taskId.trim().length > 0 && context.taskId.trim()) ||
    (typeof context.issueId === "string" && context.issueId.trim().length > 0 && context.issueId.trim()) ||
    null;
  // Operator interrupt inbox candidates: prefer context.issueId (matches the
  // server-side issue-<issueId>.json key), fall back to wakeTaskId — taskId is
  // set from the wake payload issueId for issue-scoped runs.
  const operatorInterruptIssueIds = [
    ...new Set(
      [
        typeof context.issueId === "string" ? context.issueId.trim() : "",
        wakeTaskId ?? "",
      ].filter((value) => value.length > 0),
    ),
  ];
  const wakeReason =
    typeof context.wakeReason === "string" && context.wakeReason.trim().length > 0
      ? context.wakeReason.trim()
      : null;
  const wakeCommentId =
    (typeof context.wakeCommentId === "string" && context.wakeCommentId.trim().length > 0 && context.wakeCommentId.trim()) ||
    (typeof context.commentId === "string" && context.commentId.trim().length > 0 && context.commentId.trim()) ||
    null;
  const approvalId =
    typeof context.approvalId === "string" && context.approvalId.trim().length > 0
      ? context.approvalId.trim()
      : null;
  const approvalStatus =
    typeof context.approvalStatus === "string" && context.approvalStatus.trim().length > 0
      ? context.approvalStatus.trim()
      : null;
  const linkedIssueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
    
  if (wakeTaskId) env.PAPERCLIP_TASK_ID = wakeTaskId;
  if (wakeReason) env.PAPERCLIP_WAKE_REASON = wakeReason;
  if (wakeCommentId) env.PAPERCLIP_WAKE_COMMENT_ID = wakeCommentId;
  if (approvalId) env.PAPERCLIP_APPROVAL_ID = approvalId;
  if (approvalStatus) env.PAPERCLIP_APPROVAL_STATUS = approvalStatus;
  if (linkedIssueIds.length > 0) env.PAPERCLIP_LINKED_ISSUE_IDS = linkedIssueIds.join(",");
  if (workspaceCwd) env.PAPERCLIP_WORKSPACE_CWD = workspaceCwd;
  if (workspaceSource) env.PAPERCLIP_WORKSPACE_SOURCE = workspaceSource;
  if (workspaceId) env.PAPERCLIP_WORKSPACE_ID = workspaceId;
  if (workspaceRepoUrl) env.PAPERCLIP_WORKSPACE_REPO_URL = workspaceRepoUrl;
  if (workspaceRepoRef) env.PAPERCLIP_WORKSPACE_REPO_REF = workspaceRepoRef;
  if (agentHome) env.AGENT_HOME = agentHome;
  if (workspaceHints.length > 0) env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(workspaceHints);

  const configuredEnv = buildPaperclipExecutionEnv(env, envConfig, authToken);
  const runtimeEnv = Object.fromEntries(
    Object.entries(
      ensurePathInEnv({
        ...sanitizeInheritedPaperclipEnv(process.env),
        ...configuredEnv,
      }),
    ).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 20);
  const maxTurns = resolvePiMaxTurns(config);
  const configuredExtraArgs = (() => {
    const fromExtraArgs = asStringArray(config.extraArgs);
    if (fromExtraArgs.length > 0) return fromExtraArgs;
    return asStringArray(config.args);
  })();
  const extraArgs = [...buildPiRuntimeResourceArgs(), ...configuredExtraArgs];

  const sessionResolveStart = process.hrtime.bigint();
  const sessionResolution = await resolvePiSessionForExecution({
    context,
    runtime,
    cwd,
    sessionsDir,
    agentId: agent.id,
    onLog,
    buildSessionPath,
  });
  if (sessionResolution.failure) return sessionResolution.failure;
  const { runtimeSessionId, canResumeSession, sessionPath } = sessionResolution;
  timing.sessionResolveMs = hrElapsedMs(sessionResolveStart);

  // Handle instructions file and build system prompt extension
  const promptAssembleStart = process.hrtime.bigint();
  const instructionsFilePath = asString(config.instructionsFilePath, "").trim();
  const resolvedInstructionsFilePath = instructionsFilePath
    ? path.resolve(cwd, instructionsFilePath)
    : "";
  const instructionsFileDir = instructionsFilePath ? `${path.dirname(instructionsFilePath)}/` : "";
  
  let systemPromptExtension = "";
  let instructionsReadFailed = false;
  if (resolvedInstructionsFilePath) {
    try {
      const loadedInstructions = applyInstructionInjectionPolicy(
        await loadInstructionsWithInlinedReferences(resolvedInstructionsFilePath),
        ctx.context,
      );
      const instructionsContents = loadedInstructions.content;
      systemPromptExtension =
        `${instructionsContents}\n\n` +
        `The above agent instructions were loaded from ${resolvedInstructionsFilePath}. ` +
        `Resolve any relative file references from ${instructionsFileDir}.\n\n` +
        `You are agent {{agent.id}} ({{agent.name}}). Continue your Paperclip work. ` +
        `Follow the Paperclip heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. ` +
        `Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. ` +
        `Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. ` +
        `If no assignments are returned, exit the heartbeat.`;
      await onLog(
        "stdout",
        `[paperclip] Loaded agent instructions file: ${resolvedInstructionsFilePath}\n`,
      );
      for (const includedPath of loadedInstructions.includedPaths) {
        await onLog("stdout", `[paperclip] Inlined referenced agent instructions file: ${includedPath}\n`);
      }
      for (const warning of loadedInstructions.warnings) {
        await onLog("stdout", `[paperclip] Warning: ${warning}\n`);
      }
    } catch (err) {
      clearInstructionInjectionDelivery(ctx.context);
      instructionsReadFailed = true;
      const reason = err instanceof Error ? err.message : String(err);
      await onLog(
        "stdout",
        `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsFilePath}": ${reason}\n`,
      );
      // Fall back to base prompt template
      systemPromptExtension = promptTemplate;
    }
  } else {
    systemPromptExtension = promptTemplate;
  }

  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id, companyId: agent.companyId, runId,
    company: { id: agent.companyId }, agent,
    run: { id: runId, source: "on_demand" }, context,
  };
  const renderedSystemPromptExtension = renderTemplate(systemPromptExtension, templateData);
  const renderedHeartbeatPrompt = renderTemplate(promptTemplate, templateData);
  const renderedBootstrapPrompt =
    !canResumeSession && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const { userPrompt, runtimeBrief } = buildPiUserPrompt({
    canResumeSession, renderedBootstrapPrompt, renderedHeartbeatPrompt, context,
  });
  const promptMetrics = {
    systemPromptChars: renderedSystemPromptExtension.length,
    promptChars: userPrompt.length,
    bootstrapPromptChars: renderedBootstrapPrompt.length,
    sessionHandoffChars: runtimeBrief.length,
    heartbeatPromptChars: renderedHeartbeatPrompt.length,
  };
  timing.promptAssembleMs = hrElapsedMs(promptAssembleStart);

  const commandNotes = (() => {
    if (!resolvedInstructionsFilePath) return [] as string[];
    if (instructionsReadFailed) {
      return [
        `Configured instructionsFilePath ${resolvedInstructionsFilePath}, but file could not be read; continuing without injected instructions.`,
      ];
    }
    return [
      `Loaded agent instructions from ${resolvedInstructionsFilePath}`,
      `Appended instructions + path directive to system prompt (relative references from ${instructionsFileDir}).`,
    ];
  })();

  const buildRpcStdin = (promptId: string): string => {
    // Send the prompt as an RPC command
    const promptCommand = {
      type: "prompt",
      id: promptId,
      message: userPrompt,
    };
    return JSON.stringify(promptCommand) + "\n";
  };

  const perCallTimeFuseConfig = resolvePiPerCallTimeFuseConfig(config);
  const turnLoopGuard = new PiTurnLoopGuard({ maxTurns, timeFuse: perCallTimeFuseConfig });
  let attemptSequence = 0;
  const runAttempt = async (sessionFile: string) => {
    const promptId = randomUUID();
    const args = piFlavor.buildArgs({
      command,
      prompt: userPrompt,
      resumeSessionId: canResumeSession ? sessionFile : null,
      model,
      effort: thinking,
      maxTurns,
      extraArgs,
      config,
      provider,
      modelId,
      thinking,
      systemPromptExtension: renderedSystemPromptExtension,
      skillsDir,
      sessionFile,
    });
    if (onMeta) {
      await onMeta({
        adapterType: "pi_local",
        command,
        cwd,
        commandNotes,
        commandArgs: args,
        env: redactEnvForLogs(env),
        prompt: userPrompt,
        promptMetrics,
        context,
      });
    }

    // Buffer stdout by lines to handle partial JSON chunks
    let stdoutBuffer = "";
    const capturedOutput = { stdout: "", stderr: "" };
    let turnLoopAbort: PiTurnLoopGuardAbort | null = null;
    // pi --mode rpc exits on stdin EOF: if stdin closes right after the prompt
    // is written, pi accepts the prompt, records the user message, and exits 0
    // before any model call (4s no-op "succeeded" runs). Hold stdin open until
    // the run settles so the model turn(s) run to completion; stdin then closes
    // and pi exits cleanly. Child exit and the run timeout path both close/kill
    // the child independently of this promise.
    let releaseStdin = () => {};
    const stdinRelease = new Promise<void>((resolve) => {
      releaseStdin = resolve;
    });
    let promptRejection: string | null = null;
    // Phase-0 timing: set right before the child spawn call; used by the
    // first-event/settled/exit measurements below. Observation only.
    let spawnStartedAt: bigint | null = null;
    const recordSettledMs = (): void => {
      if (spawnStartedAt !== null && timing.settledMs === undefined) {
        timing.settledMs = hrElapsedMs(spawnStartedAt);
      }
    };
    const releaseStdinNow = (): void => {
      recordSettledMs();
      releaseStdin();
    };
    const releaseOnPromptRejection = (line: string): void => {
      let response: { type?: unknown; id?: unknown; command?: unknown; success?: unknown; error?: unknown } | null;
      try { response = JSON.parse(line) as typeof response; } catch { return; }
      if (response?.type !== "response" || response.id !== promptId || response.command !== "prompt" || response.success !== false) return;
      const error = response.error;
      promptRejection = typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : "Pi rejected the prompt command";
      // A matching machine rejection ends this RPC command. A success response is only preflight acceptance.
      releaseStdin();
    };
    const releaseStdinOnSettledEvent = (line: string): void => {
      if (!line.includes('"agent_settled"') && !line.includes('"auto_retry_end"')) return;
      let parsed: { type?: unknown; success?: unknown };
      try {
        parsed = JSON.parse(line) as typeof parsed;
      } catch {
        // non-JSON stdout line — ignore
        return;
      }
      switch (parsed?.type) {
        case "agent_settled":
          // Definitive settle signal: no automatic retry or queued continuation remains.
          releaseStdinNow();
          break;
        case "auto_retry_end":
          if (parsed.success !== true) {
            // The explicit terminal retry event means Pi has no retry remaining.
            releaseStdinNow();
          }
          break;
      }
    };
    const observeTurnLoopGuard = async (line: string): Promise<void> => {
      if (onActivity) {
        let eventType: unknown;
        try { eventType = (JSON.parse(line) as { type?: unknown }).type; } catch {}
        if (eventType === "turn_start" || eventType === "turn_end"
          || eventType === "tool_execution_start" || eventType === "tool_execution_end") {
          await onActivity(eventType);
        }
      }
      if (turnLoopAbort) return;
      const action = turnLoopGuard.observeLine(line);
      if (!action) return;
      if (action.type === "steer") {
        writeStdinChunk?.(`${JSON.stringify({ type: "prompt", message: action.message })}\n`);
        return;
      }
      turnLoopAbort = action.abort;
      writeStdinChunk?.(`${JSON.stringify({ type: "abort", id: randomUUID() })}\n`);
    };
    const bufferedOnLog = async (stream: "stdout" | "stderr", chunk: string) => {
      await emitOutputActivity(`${stream}_chunk`, stream === "stdout" && stdoutChunkHasLifecycleEvent(chunk));
      capturedOutput[stream] = appendWithCap(capturedOutput[stream], chunk);
      if (stream === "stderr") {
        // Pass stderr through immediately (not JSONL)
        await onLog(stream, chunk);
        return;
      }
      
      // Buffer stdout and emit only complete lines
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      // Keep the last (potentially incomplete) line in the buffer
      stdoutBuffer = lines.pop() || "";
      
      // Emit complete lines
      for (const line of lines) {
        if (line) {
          if (spawnStartedAt !== null && timing.firstEventMs === undefined) {
            try {
              JSON.parse(line);
              timing.firstEventMs = hrElapsedMs(spawnStartedAt);
            } catch {
              // not a JSON line yet — keep waiting for the first parseable one
            }
          }
          releaseOnPromptRejection(line);
          releaseStdinOnSettledEvent(line);
          await observeTurnLoopGuard(line);
          await onLog(stream, line + "\n");
        }
      }
    };

    const spawnStart = process.hrtime.bigint();
    spawnStartedAt = spawnStart;
    // Operator interrupt inbox: poll mid-run for user comments left on this
    // run's issue and inject them into the live child stdin as extra RPC
    // prompt commands. Polling is cleaned up when the attempt settles.
    let writeStdinChunk: ((chunk: string) => boolean) | null = null;
    let childPid: number | null = null, childStartedAtMs: number | null = null;
    const ownershipTrackerRef: { current: ReturnType<typeof createPiProcessOwnershipTracker> | null } = { current: null };
    let observeFuseAbort: () => void = () => {};
    const fuseAbortObserved = new Promise<void>((resolve) => { observeFuseAbort = resolve; });
    const terminateAttemptProcessTree = createPiProcessTreeTerminator({
      pid: () => childPid,
      graceSec,
      shutdownHardBoundMs: perCallTimeFuseConfig.shutdownHardBoundMs,
      onLog,
      rootStartedAtMs: () => childStartedAtMs,
      ownership: () => ownershipTrackerRef.current?.snapshot() ?? null,
    });
    let processTreeShutdown: PiProcessTreeShutdown | null = null;
    attemptSequence += 1;
    turnLoopGuard.beginAttempt(`${runId}:attempt-${attemptSequence}`, (abort) => {
      if (!turnLoopAbort) turnLoopAbort = abort;
      writeStdinChunk?.(`${JSON.stringify({ type: "abort", id: randomUUID() })}\n`);
      terminateAttemptProcessTree.start();
      observeFuseAbort();
    });
    const interruptPoller = startOperatorInterruptPolling({
      agentHome,
      issueIds: operatorInterruptIssueIds,
      intervalMs: resolveOperatorInterruptPollMs(),
      writeStdin: (chunk) => writeStdinChunk?.(chunk) ?? false,
      onWarn: (err, message) => {
        void onLog("stdout", `[paperclip] ${message}: ${err instanceof Error ? err.message : String(err)}\n`).catch(
          () => {},
        );
      },
    });
    let proc: Awaited<ReturnType<typeof runChildProcess>>;
    try {
      const childPromise = runChildProcess(runId, command, args, {
        cwd,
        env: runtimeEnv,
        timeoutSec,
        graceSec,
        fatalOnLogError: true,
        onSpawn: async (meta) => {
          const ownership = {
            pid: meta.pid,
            pgid: process.platform === "win32" ? null : meta.pid,
            startTimeMs: Date.parse(meta.startedAt),
          };
          childPid = ownership.pid;
          childStartedAtMs = Number.isFinite(ownership.startTimeMs) ? ownership.startTimeMs : null;
          if (ownership.pgid !== null) {
            ownershipTrackerRef.current = createPiProcessOwnershipTracker({
              pid: ownership.pid,
              rootStartedAtMs: childStartedAtMs,
              rootPgid: ownership.pgid,
              pollIntervalMs: perCallTimeFuseConfig.ownershipPollMs,
            });
            ownershipTrackerRef.current.start();
          }
          timing.spawnMs = hrElapsedMs(spawnStart);
          if (onSpawn) await onSpawn(meta);
        },
        onLog: bufferedOnLog,
        stdin: buildRpcStdin(promptId),
        stdinRelease,
        stdinOnReady: (write) => {
          writeStdinChunk = write;
        },
      });
      proc = await awaitPiChildProcessOrFuseSettlement({
        childPromise,
        fuseAbort: fuseAbortObserved,
        settleShutdown: () => terminateAttemptProcessTree.settle(),
        pid: () => childPid,
        startedAtMs: () => childStartedAtMs,
        output: () => ({ stdout: capturedOutput.stdout, stderr: capturedOutput.stderr }),
      });
    } finally {
      writeStdinChunk = null;
      interruptPoller.stop();
      turnLoopGuard.endAttempt();
      releaseStdin();
      releaseStdin = () => {};
      processTreeShutdown = await terminateAttemptProcessTree.settle();
      ownershipTrackerRef.current?.stop();
    }
    timing.exitMs = hrElapsedMs(spawnStart);
    
    // Flush any remaining buffer content
    if (stdoutBuffer) {
      await onLog("stdout", stdoutBuffer);
    }

    const parseStart = process.hrtime.bigint();
    const parsed = parsePiJsonl(proc.stdout);
    if (promptRejection) parsed.errors.push(promptRejection);
    const observedTurnLoopAbort = turnLoopAbort as PiTurnLoopGuardAbort | null;
    if (observedTurnLoopAbort) parsed.errors.push(observedTurnLoopAbort.message);
    timing.parseMs = hrElapsedMs(parseStart);
    
    return {
      proc,
      rawStderr: proc.stderr,
      parsed,
      turnLoopAbort,
      processTreeShutdown,
    };
  };

  const toResult = (
    attempt: {
      proc: { exitCode: number | null; signal: string | null; timedOut: boolean; stdout: string; stderr: string };
      rawStderr: string;
      parsed: ReturnType<typeof parsePiJsonl>;
      turnLoopAbort: PiTurnLoopGuardAbort | null;
      processTreeShutdown: PiProcessTreeShutdown | null;
    },
    resolvedSessionPath: string,
    clearSessionOnMissingSession = false,
  ): AdapterExecutionResult => {
    if (attempt.proc.timedOut) {
      return {
        exitCode: attempt.proc.exitCode,
        signal: attempt.proc.signal,
        timedOut: true,
        errorMessage: `Timed out after ${timeoutSec}s`,
        clearSession: clearSessionOnMissingSession,
      };
    }

    const resolvedSessionId = clearSessionOnMissingSession ? null : resolvedSessionPath;
    const resolvedSessionParams = resolvedSessionId
      ? { sessionId: resolvedSessionId, cwd }
      : null;

    const stderrLine = firstNonEmptyLine(attempt.proc.stderr);
    const rawExitCode = attempt.proc.exitCode;
    const structuredErrorMessage = attempt.parsed.errors.join("; ");
    // An output-free clean exit does not prove completion. Preserve its raw
    // evidence and session while exposing a distinct failure to the caller.
    const noAssistantOutput =
      attempt.parsed.messages.length === 0 &&
      attempt.parsed.toolCalls.length === 0 &&
      attempt.parsed.usage.outputTokens === 0;
    const noopExitSuccess =
      !structuredErrorMessage &&
      rawExitCode === 0 &&
      !attempt.proc.signal &&
      noAssistantOutput;
    const noopErrorMessage = "Pi exited 0 without any assistant output (possible stdin EOF regression)";
    const forceFailure = Boolean(structuredErrorMessage) || noopExitSuccess;
    const effectiveExitCode = forceFailure && (rawExitCode === 0 || (rawExitCode == null && !attempt.proc.signal)) ? 1 : rawExitCode;
    const fallbackErrorMessage = stderrLine || `Pi exited with code ${effectiveExitCode ?? -1}`;

    return {
      exitCode: effectiveExitCode,
      signal: attempt.proc.signal,
      timedOut: false,
      errorMessage: structuredErrorMessage
        ? structuredErrorMessage
        : noopExitSuccess
          ? noopErrorMessage
          : (effectiveExitCode ?? 0) === 0 && !attempt.proc.signal
            ? null
            : fallbackErrorMessage,
      ...(attempt.turnLoopAbort
        ? { errorCode: attempt.turnLoopAbort.errorCode }
        : noopExitSuccess
          ? { errorCode: "pi_noop_stdin_eof" }
          : {}),
      ...(attempt.turnLoopAbort?.errorCode === PI_PER_CALL_TIME_FUSE_ERROR_CODE && attempt.processTreeShutdown ? { errorMeta: buildPiPerCallTimeFuseErrorMeta(attempt.processTreeShutdown) } : {}),
      usage: {
        inputTokens: attempt.parsed.usage.inputTokens,
        outputTokens: attempt.parsed.usage.outputTokens,
        cachedInputTokens: attempt.parsed.usage.cachedInputTokens,
        ...(attempt.parsed.usage.peakTurnContextTokens !== undefined
          ? { peakTurnContextTokens: attempt.parsed.usage.peakTurnContextTokens }
          : {}),
        ...(attempt.parsed.usage.lastTurnContextTokens !== undefined
          ? { lastTurnContextTokens: attempt.parsed.usage.lastTurnContextTokens }
          : {}),
      },
      sessionId: resolvedSessionId,
      sessionParams: resolvedSessionParams,
      sessionDisplayId: resolvedSessionId,
      provider, biller: piBiller, model,
      billingType: "unknown",
      costUsd: attempt.parsed.usage.costUsd,
      costPricingStatus: attempt.parsed.costPricingStatus,
      resultJson: {
        stdout: attempt.proc.stdout,
        stderr: attempt.proc.stderr,
      },
      summary: attempt.parsed.finalMessage ?? attempt.parsed.messages.join("\n\n").trim(),
      clearSession: Boolean(clearSessionOnMissingSession),
    };
  };

  const emitTimingLog = async (): Promise<void> => {
    timing.totalMs = hrElapsedMs(executeStartedAt);
    const payload: Record<string, string | number | boolean> = { type: "pi-local-timing" };
    for (const [key, value] of Object.entries(timing)) {
      if (value !== undefined) payload[key] = value;
    }
    // Best-effort observability: a failure to persist the timing line must not
    // turn an otherwise-successful run into a thrown adapter error.
    try {
      await onLog("stderr", `${JSON.stringify(payload)}\n`);
    } catch {
      // ignore — timing log is display-only
    }
  };

  // Shared in-process 429 (code 1302) cooldown gate: any run that observes a
  // provider rate limit arms the gate for its provider/biller bucket, and
  // every entering run (including heartbeat transient requeues) waits out the
  // window — staggered, so concurrent waiters restart sequentially.
  const rateLimitConfig = resolvePiRateLimitBackoffConfig();
  const piBiller = resolvePiBiller(runtimeEnv, provider);
  const rateLimitGateKey = buildRateLimitGateKey(piBiller, provider);
  const rateLimitBudgetMs = timeoutSec > 0 ? timeoutSec * 1000 : Number.POSITIVE_INFINITY;
  let rateLimitRetries = 0;
  let rateLimitWaitMsTotal = 0;

  const entrySlot = reserveProviderRateLimitSlot(rateLimitGateKey);
  if (entrySlot.waitMs > 0) {
    if (entrySlot.waitMs > rateLimitBudgetMs) {
      await onLog(
        "stdout",
        `[paperclip] Pi rate-limit cooldown active on ${rateLimitGateKey}: ${entrySlot.waitMs}ms wait exceeds the ${timeoutSec}s timeout budget; failing fast instead of hitting the provider.\n`,
      );
      // `adapter_failed` (not an unregistered pseudo-code) keeps the
      // heartbeat-level adapter_failed retry and the R1 auto-recoverable
      // human-card gate working; `[provider_rate_limited]` stays in the
      // message as the diagnostic identifier. The session fields stay
      // populated so the task's session linkage survives the early return.
      const earlyResult: AdapterExecutionResult = {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorMessage: `Pi provider rate limit cooldown active: needs ${entrySlot.waitMs}ms but the timeout budget is ${timeoutSec}s [provider_rate_limited]`,
        errorCode: "adapter_failed",
        sessionId: sessionPath,
        sessionParams: { sessionId: sessionPath, cwd },
        sessionDisplayId: sessionPath,
        provider,
        biller: piBiller,
        model,
        billingType: "unknown",
        clearSession: false,
      };
      await emitTimingLog();
      return earlyResult;
    }
    await onLog(
      "stdout",
      `[paperclip] Pi rate-limit cooldown active on ${rateLimitGateKey}: waiting ${entrySlot.waitMs}ms before starting.\n`,
    );
    await sleepForMs(entrySlot.waitMs);
    rateLimitWaitMsTotal += entrySlot.waitMs;
    timing.rateLimitWaitMs = rateLimitWaitMsTotal;
  }

  // Validate the model only after the shared provider cooldown gate. Model
  // discovery itself may spawn the CLI, so doing it before the gate can burn
  // the cooldown window before the reservation is even checked.
  const modelCheckStart = process.hrtime.bigint();
  await ensurePiModelConfiguredAndAvailable({
    model,
    command,
    cwd,
    env: runtimeEnv,
    onCacheHit: (cacheHit) => {
      timing.modelCacheHit = cacheHit;
    },
  });
  timing.modelCheckMs = hrElapsedMs(modelCheckStart);

  // Snapshot the session file's bytes right before the first attempt. A
  // 429-1302 retry restores this state (rolling back only the broken error
  // turn the failed attempt appended) so the existing context, injected
  // instructions, and compact directives survive on the SAME session path;
  // a heartbeat-level retry after exhausted adapter retries inherits the
  // same clean snapshot.
  const initialSessionSnapshot = await fs.readFile(sessionPath).catch(() => null);
  let current = await runAttempt(sessionPath);

  // 429 (code 1302) backoff retry loop. Detection always arms the shared
  // cooldown gate first — even when this run will not retry (side effects
  // already started, retries exhausted, or budget too small) — so the next
  // queued run waits out the rate-limit window before touching the provider.
  for (;;) {
    const failed =
      !current.proc.timedOut &&
      !current.proc.signal &&
      ((current.proc.exitCode ?? 0) !== 0 || current.parsed.errors.length > 0);
    if (!failed) break;
    const evidence = {
      errors: current.parsed.errors,
      stdout: current.proc.stdout,
      stderr: current.rawStderr,
      exitCode: current.proc.exitCode,
    };
    if (!detectPiRateLimit1302(evidence)) break;
    const retryAfterMs = parseRetryAfterMs(evidence);
    const backoffMs = computeRateLimitBackoffMs(rateLimitRetries, retryAfterMs, rateLimitConfig);
    recordProviderRateLimitCooldown(rateLimitGateKey, backoffMs);
    if (current.parsed.toolCalls.length > 0) {
      await onLog(
        "stdout",
        `[paperclip] Pi rate limit 429 (code 1302) hit after tool calls already ran; not re-running automatically to avoid duplicated side effects (shared cooldown set for ${backoffMs}ms).\n`,
      );
      break;
    }
    if (rateLimitRetries >= rateLimitConfig.maxRetries) {
      await onLog(
        "stdout",
        `[paperclip] Pi rate limit 429 (code 1302) persists after ${rateLimitRetries} backoff retries; returning failure (shared cooldown set for ${backoffMs}ms).\n`,
      );
      // No side effects ran and no output was produced: roll the session back
      // to its pre-attempt bytes so a heartbeat-level retry resumes the clean
      // existing session instead of the broken 429 error turn.
      if (initialSessionSnapshot !== null) {
        await fs.writeFile(sessionPath, initialSessionSnapshot);
      }
      break;
    }
    if (rateLimitWaitMsTotal + backoffMs > rateLimitBudgetMs) {
      await onLog(
        "stdout",
        `[paperclip] Pi rate limit 429 (code 1302) detected; ${backoffMs}ms backoff exceeds the remaining timeout budget; returning failure (shared cooldown set).\n`,
      );
      if (initialSessionSnapshot !== null) {
        await fs.writeFile(sessionPath, initialSessionSnapshot);
      }
      break;
    }
    rateLimitRetries += 1;
    timing.rateLimitRetries = rateLimitRetries;
    await onLog(
      "stdout",
      `[paperclip] Pi rate limit 429 (code 1302) detected; backing off ${backoffMs}ms${retryAfterMs != null ? ` (Retry-After ${retryAfterMs}ms)` : ""} before retry ${rateLimitRetries}/${rateLimitConfig.maxRetries} on the same session restored to its pre-attempt state.\n`,
    );
    await sleepForMs(backoffMs);
    rateLimitWaitMsTotal += backoffMs;
    timing.rateLimitWaitMs = rateLimitWaitMsTotal;
    // The failed attempt produced no assistant/tool output. Restore the
    // session file to its pre-attempt bytes (rolling back only the broken
    // 429 error turn) and retry on the SAME path so the existing context
    // and injected instructions are preserved instead of starting empty.
    await fs.writeFile(sessionPath, initialSessionSnapshot ?? "");
    const retry = await runPiRetryAttempt(current, () => runAttempt(sessionPath));
    if (retry.startBlocked) {
      // Mode A shutdown blocked the retry's start: keep the last real
      // attempt's result instead of throwing.
      break;
    }
    current = retry.attempt;
  }

  const initial = current;
  const initialFailed =
    !initial.proc.timedOut && ((initial.proc.exitCode ?? 0) !== 0 || initial.parsed.errors.length > 0);
  
  if (
    canResumeSession && initialFailed && !initial.turnLoopAbort &&
    isPiUnknownSessionError(initial.proc.stdout, initial.rawStderr)
  ) {
    if (instructionInjectionRequiresSameSession(context) || hasTurnBudgetContinuationCheckpoint(context)) {
      const base = toResult(initial, sessionPath, true);
      const result = hasTurnBudgetContinuationCheckpoint(context)
        ? turnBudgetContinuationUnknownSessionResult(base, { sessionId: sessionPath, cwd })
        : base;
      await emitTimingLog();
      return result;
    }
    await onLog(
      "stdout",
      `[paperclip] Pi session "${runtimeSessionId}" is unavailable; retrying with a fresh session.\n`,
    );
    const newSessionPath = buildSessionPath(sessionsDir, agent.id, new Date().toISOString());
    try {
      await fs.writeFile(newSessionPath, "", { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
    const retry = await runPiRetryAttempt(initial, () => runAttempt(newSessionPath));
    const result = retry.startBlocked
      ? toResult(retry.attempt, sessionPath, true)
      : toResult(retry.attempt, newSessionPath);
    await emitTimingLog();
    return result;
  }

  const result = toResult(initial, sessionPath);
  await emitTimingLog();
  return result;
}
