import path from "node:path";
import {
  buildPaperclipRuntimeBrief,
  buildThinAdapterBaseEnv,
  joinPromptSections,
  renderTemplate,
  wrapOnLogWithThrottledActivity,
  type AdapterExecutionResult,
  type ThinAdapterExecutionContext,
} from "@paperwork/adapter-utils";
import { terminateChildProcessWithEscalation } from "@paperwork/adapter-utils/child-process-termination";
import {
  asNumber,
  asString,
  asStringArray,
  ensureAbsoluteDirectory,
  ensureCommandResolvable,
  redactEnvForLogs,
  runChildProcess,
  runningProcesses,
} from "@paperwork/adapter-utils/server-utils";
import { startDevinLocalActivityWatcher, type DevinLocalActivityWatcher } from "./activity.js";
import { DEVIN_LOCAL_DEFAULT_MODEL } from "./models.js";
import { buildDevinLocalArgs, devinLocalSessionCodec, isDevinLocalUnknownSessionError, parseDevinLocalOutput } from "./parse.js";

const DEFAULT_PROMPT_TEMPLATE =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperwork work. Follow the Paperwork heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.";

function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

// [PROVIDER-OUTAGE-FAILOVER S1a] 계정 수준 자격 오류(요금제 업그레이드 필요)는 실패 run 의
// stderr 에서만 판정한다. stdout 은 모델 출력이므로 절대 스캔하지 않는다.
const DEVIN_ENTITLEMENT_REQUIRED_RE = /upgrade to pro to access this model/i;

export function isDevinLocalEntitlementRequiredStderr(stderr: string): boolean {
  return typeof stderr === "string" && DEVIN_ENTITLEMENT_REQUIRED_RE.test(stderr);
}

function resolveExtraArgs(config: Record<string, unknown>): string[] {
  const extraArgs = asStringArray(config.extraArgs);
  return extraArgs.length > 0 ? extraArgs : asStringArray(config.args);
}

export function resolveDevinLocalBilling(model: string): {
  billingType: "subscription" | "unknown";
  costUsd: number | null;
} {
  if (model.trim().toLowerCase().startsWith("swe-2-flash")) {
    return { billingType: "subscription", costUsd: 0 };
  }
  return { billingType: "unknown", costUsd: null };
}

export async function execute(ctx: ThinAdapterExecutionContext): Promise<AdapterExecutionResult> {
  const { runId, agent, runtime, config, context, onLog, onActivity, onMeta, onSpawn, authToken, preparedExecution, signal } = ctx;
  if (signal?.aborted) {
    return { exitCode: null, signal: "SIGTERM", timedOut: false, errorMessage: "Execution aborted before start", clearSession: false };
  }

  const command = asString(config.command, "devin");
  const model = asString(config.model, DEVIN_LOCAL_DEFAULT_MODEL).trim() || DEVIN_LOCAL_DEFAULT_MODEL;
  const billing = resolveDevinLocalBilling(model);
  const permissionMode = asString(config.permissionMode, "dangerous").trim() || "dangerous";
  const timeoutSec = asNumber(config.timeoutSec, 0);
  const graceSec = asNumber(config.graceSec, 15);
  const extraArgs = resolveExtraArgs(config);

  const resolvedEnv = preparedExecution
    ? { cwd: preparedExecution.cwd, runtimeEnv: preparedExecution.env, redactedEnv: preparedExecution.redactedEnv }
    : (() => {
        const base = buildThinAdapterBaseEnv({ runId, agent, config, context, authToken });
        return { cwd: base.cwdInfo.cwd, runtimeEnv: base.runtimeEnv, redactedEnv: base.redactedEnv };
      })();
  const { cwd, runtimeEnv, redactedEnv } = resolvedEnv;
  await ensureAbsoluteDirectory(cwd, { createIfMissing: true });
  await ensureCommandResolvable(command, cwd, runtimeEnv);

  let resumeSessionId: string | null;
  if (preparedExecution) {
    resumeSessionId = preparedExecution.resumeSessionId;
  } else {
    const stored = devinLocalSessionCodec.deserialize(runtime.sessionParams) ?? {};
    const storedId = asString(stored.sessionId, asString(runtime.sessionId, ""));
    const storedCwd = asString(stored.cwd, "");
    const canResume = storedId.length > 0 && (storedCwd.length === 0 || path.resolve(storedCwd) === path.resolve(cwd));
    resumeSessionId = canResume ? storedId : null;
    if (storedId && !canResume) {
      await onLog("stdout", `[paperclip] Devin session "${storedId}" was saved for cwd "${storedCwd}" and will not be resumed in "${cwd}".\n`);
    }
  }

  let prompt: string;
  let promptMetrics: Record<string, number>;
  if (preparedExecution) {
    prompt = preparedExecution.prompt;
    promptMetrics = preparedExecution.promptMetrics ?? { promptChars: prompt.length };
  } else {
    const templateData = {
      agentId: agent.id, companyId: agent.companyId, runId,
      company: { id: agent.companyId }, agent, run: { id: runId, source: "on_demand" }, context,
    };
    const renderedPrompt = renderTemplate(asString(config.promptTemplate, DEFAULT_PROMPT_TEMPLATE), templateData);
    const bootstrapTemplate = asString(config.bootstrapPromptTemplate, "");
    const renderedBootstrap = !resumeSessionId && bootstrapTemplate.trim().length > 0 ? renderTemplate(bootstrapTemplate, templateData).trim() : "";
    const runtimeBrief = buildPaperclipRuntimeBrief(context);
    prompt = joinPromptSections([renderedBootstrap, runtimeBrief, renderedPrompt]);
    promptMetrics = {
      promptChars: prompt.length,
      bootstrapPromptChars: renderedBootstrap.length,
      sessionHandoffChars: runtimeBrief.length,
      heartbeatPromptChars: renderedPrompt.length,
    };
  }

  const args = buildDevinLocalArgs({ model, permissionMode, sessionId: resumeSessionId, extraArgs, prompt });
  if (onMeta) {
    await onMeta({
      adapterType: "devin_local",
      command,
      cwd,
      commandArgs: args,
      commandNotes: preparedExecution?.commandNotes,
      env: redactEnvForLogs(redactedEnv),
      prompt,
      promptMetrics,
      context,
    });
  }

  const onLogWithActivity = wrapOnLogWithThrottledActivity(onLog, onActivity);
  let activityWatcher: DevinLocalActivityWatcher | null = null;
  const stopActivityWatcher = () => {
    activityWatcher?.stop();
    activityWatcher = null;
  };
  const onSpawnWithWatcher = async (meta: { pid: number; startedAt: string }) => {
    activityWatcher?.stop();
    activityWatcher = startDevinLocalActivityWatcher({
      rootPid: meta.pid, rootStartedAt: meta.startedAt, cwd,
      resumedSessionId: resumeSessionId, env: runtimeEnv, onActivity, onLog,
    });
    if (ctx.signal) {
      queueMicrotask(() => {
        const tracked = runningProcesses.get(runId);
        if (tracked) terminateChildProcessWithEscalation(tracked.child, tracked.graceSec, { signal: ctx.signal });
      });
    }
    if (onSpawn) await onSpawn(meta);
  };

  let proc;
  try {
    proc = await runChildProcess(runId, command, args, {
      cwd, env: runtimeEnv, timeoutSec, graceSec,
      onLog: onLogWithActivity, onSpawn: onSpawnWithWatcher, stdin: "",
    });
  } finally {
    stopActivityWatcher();
  }

  const parsed = parseDevinLocalOutput(proc.stdout);
  if (proc.timedOut) {
    const sessionId = parsed.sessionId ?? resumeSessionId;
    return {
      exitCode: proc.exitCode, signal: proc.signal, timedOut: true,
      errorMessage: `Timed out after ${timeoutSec}s`, errorCode: "timeout",
      sessionId, sessionParams: sessionId ? { sessionId, cwd } : null, sessionDisplayId: sessionId, clearSession: false,
    };
  }

  const exitCode = proc.exitCode;
  const failed = (exitCode ?? 0) !== 0 || Boolean(proc.signal);
  const unknownSession = Boolean(resumeSessionId && failed && isDevinLocalUnknownSessionError(proc.stdout, proc.stderr));
  const entitlementRequired = failed && !unknownSession && isDevinLocalEntitlementRequiredStderr(proc.stderr);
  const sessionId = unknownSession ? null : (parsed.sessionId ?? resumeSessionId);
  const sessionParams = sessionId ? { sessionId, cwd } : null;
  const stderrLine = firstNonEmptyLine(proc.stderr);
  return {
    exitCode, signal: proc.signal, timedOut: false,
    errorMessage: failed ? stderrLine || `Devin exited with code ${exitCode ?? -1}` : null,
    errorCode: unknownSession ? "unknown_session" : entitlementRequired ? "provider_entitlement_required" : null,
    usage: parsed.usage, sessionId, sessionParams, sessionDisplayId: sessionId,
    provider: "devin", biller: "devin", model, billingType: billing.billingType, costUsd: billing.costUsd,
    resultJson: { stdout: proc.stdout, stderr: proc.stderr },
    summary: parsed.summary, clearSession: unknownSession,
  };
}
