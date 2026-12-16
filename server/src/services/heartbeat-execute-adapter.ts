import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildThinAdapterBaseEnv,
  type AdapterAgent,
  type AdapterExecutionResult,
  type AdapterInvocationMeta,
  type AdapterRuntime,
  type AdapterSessionCodec,
  type AdapterSessionUpdate,
  type ServerAdapterModule,
  type ThinAdapterExecutionContext,
} from "@paperwork/adapter-utils";
import {
  asString,
  isChildProcessStartRejectedError,
  parseObject,
  readPaperclipRuntimeSkillEntries,
  type PaperclipSkillEntry,
} from "@paperwork/adapter-utils/server-utils";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { assertAdapterModelPreflight, type AdapterModelListFn } from "./heartbeat-adapter-preflight.js";
import { executeWithUnknownSessionFreshRetry } from "./heartbeat-adapter-session-retry.js";
import { resolvePreparedAdapterGuardPolicy } from "./heartbeat-execution-guards.js";
import { prepareHeartbeatAdapterExecution } from "./heartbeat-execution-prepare.js";
import {
  createEphemeralSkillsDir,
  materializeIsolatedSkillsDir,
  resolveDesiredSkillNames,
} from "./heartbeat-skill-materializer.js";
import { registerOperatorInterruptStdinWriter } from "./operator-interrupt.js";

const __moduleDir = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT_CANDIDATES = [
  path.resolve(__moduleDir, "../../../skills"),
  path.resolve(__moduleDir, "../../../../skills"),
];
const activeAbortControllers = new Map<string, AbortController>();

export interface ExecuteHeartbeatAdapterInput {
  adapter: ServerAdapterModule;
  adapterType: string;
  runId: string;
  agent: AdapterAgent;
  runtime: AdapterRuntime;
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agentMemoryBrief?: string | null;
  excludedContextSectionIds?: string[];
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  onActivity?: (signal?: string) => void | Promise<void>;
  onMeta?: (meta: AdapterInvocationMeta) => Promise<void>;
  onSessionUpdate?: (update: AdapterSessionUpdate) => Promise<void>;
  onSpawn?: (meta: { pid: number; startedAt: string }) => Promise<void>;
  authToken?: string;
  sessionCodec?: AdapterSessionCodec | null;
  signal?: AbortSignal;
  listModels?: AdapterModelListFn;
  skillEntries?: PaperclipSkillEntry[];
}

/** Abort a live adapter execution via its runtime `AbortSignal`, when active. */
export function abortHeartbeatAdapterExecution(runId: string, reason?: unknown): boolean {
  const controller = activeAbortControllers.get(runId);
  if (!controller || controller.signal.aborted) return false;
  controller.abort(reason);
  return true;
}

function isEnvDisabled(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

function resolveInterruptTargets(agentId: string, context: Record<string, unknown>) {
  const wsAgentHome = asString(parseObject(context.paperclipWorkspace).agentHome, "").trim();
  const agentHome = wsAgentHome || resolveDefaultAgentWorkspaceDir(agentId);
  const issueIds = [...new Set([asString(context.issueId, "").trim(), asString(context.taskId, "").trim()].filter(Boolean))];
  return { agentHome, issueIds };
}

async function runAdapterPreflightIfSupported(input: {
  adapter: ServerAdapterModule;
  adapterType: string;
  config: Record<string, unknown>;
  listModels?: AdapterModelListFn;
}): Promise<void> {
  // Enforce model preflight when injected (tests) or for real `pi_local` adapters;
  // bare test mocks and non-strict adapters stay backward compatible.
  if (!input.listModels && (input.adapterType !== "pi_local" || typeof input.adapter.listModels !== "function")) return;
  const configuredCommand = asString(input.config.command, "").trim();
  const customPiCmd = input.adapterType === "pi_local" && configuredCommand.length > 0 && configuredCommand !== "pi";
  const listModels: AdapterModelListFn = input.listModels ?? (customPiCmd
    ? async () => {
        const model = asString(input.config.model, "").trim();
        return model ? [{ id: model, label: model }] : [];
      }
    : async (_type, provider) => input.adapter.listModels!(provider));
  await assertAdapterModelPreflight({ adapterType: input.adapterType, config: input.config, listModels });
}

async function materializeSkillsForExecution(input: {
  adapter: ServerAdapterModule;
  adapterType: string;
  agentId: string;
  cwd: string;
  config: Record<string, unknown>;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  skillEntries?: PaperclipSkillEntry[];
}): Promise<{ skillsDir: string | null; desiredSkills: string[] | undefined; cleanup: () => Promise<void> }> {
  const noop = async () => {};
  const shouldMaterialize = Boolean(
    input.skillEntries ||
      input.adapter.requiresMaterializedRuntimeSkills ||
      input.adapter.type === "pi_local" ||
      input.adapter.type === "codex_local" ||
      input.adapter.type === "claude_local",
  );
  if (!shouldMaterialize) return { skillsDir: null, desiredSkills: undefined, cleanup: noop };

  const skillEntries =
    input.skillEntries ?? (await readPaperclipRuntimeSkillEntries(input.config, __moduleDir, SKILL_ROOT_CANDIDATES));
  const desiredSkills = resolveDesiredSkillNames(input.config, skillEntries);

  if (input.adapterType === "claude_local") {
    const eph = await createEphemeralSkillsDir({ skillEntries, desiredSkillNames: desiredSkills, adapterSubdir: ".claude" });
    return { skillsDir: eph.rootDir, desiredSkills, cleanup: eph.cleanup };
  }
  if (input.adapterType === "codex_local") {
    const skillsDir = path.join(input.cwd, ".agents", "skills");
    if (skillEntries.length > 0 && desiredSkills.length > 0) {
      await materializeIsolatedSkillsDir({
        skillsHome: skillsDir, skillEntries, desiredSkillNames: desiredSkills,
        pruneBrokenOnly: true, logStream: "stdout", onLog: input.onLog,
      });
    }
    return { skillsDir, desiredSkills, cleanup: noop };
  }
  if (input.adapterType === "pi_local") {
    const envCfg = parseObject(input.config.env);
    const piHome = path.resolve((typeof envCfg.HOME === "string" && envCfg.HOME.trim()) || os.homedir());
    const legacySkillsDir = path.join(piHome, ".pi", "agent", "skills");
    if (isEnvDisabled(envCfg.PAPERWORK_PI_ISOLATED_SKILLS) || isEnvDisabled(process.env.PAPERWORK_PI_ISOLATED_SKILLS)) {
      await input.onLog("stderr", `[paperclip] PAPERWORK_PI_ISOLATED_SKILLS is disabled; using legacy Pi skills dir ${legacySkillsDir} without managed injection\n`);
      return { skillsDir: legacySkillsDir, desiredSkills, cleanup: noop };
    }
    const skillsDir = path.join(piHome, ".pi", "paperclip-managed", "skills", encodeURIComponent(input.agentId.trim() || "agent"));
    await materializeIsolatedSkillsDir({
      skillsHome: skillsDir, skillEntries, desiredSkillNames: desiredSkills,
      legacySkillsHome: legacySkillsDir, logStream: "stderr", onLog: input.onLog,
    });
    return { skillsDir, desiredSkills, cleanup: noop };
  }
  return { skillsDir: null, desiredSkills, cleanup: noop };
}

/**
 * Runtime control-plane wrapper around `adapter.execute()`:
 * enforces model preflight, materializes skills, builds `PreparedAdapterExecution`,
 * wires `signal` and `onStdinReady`, and applies single-attempt `unknown_session`
 * fresh-session retry (fail-closed for `P0-31` & compact instruction injection).
 */
export async function executeHeartbeatAdapter(input: ExecuteHeartbeatAdapterInput): Promise<AdapterExecutionResult> {
  const { adapter, adapterType, runId, agent, runtime, config, context, onLog, authToken } = input;
  await runAdapterPreflightIfSupported({ adapter, adapterType, config, listModels: input.listModels });

  const abortController = new AbortController();
  const onOuterAbort = () => abortController.abort(input.signal?.reason);
  if (input.signal) {
    if (input.signal.aborted) abortController.abort(input.signal.reason);
    else input.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  activeAbortControllers.set(runId, abortController);

  const { cwdInfo } = buildThinAdapterBaseEnv({ runId, agent, config, context, authToken });
  const guardPolicy = resolvePreparedAdapterGuardPolicy({ adapterType, config });
  const skills = await materializeSkillsForExecution({
    adapter, adapterType, agentId: agent.id, cwd: cwdInfo.cwd, config, onLog, skillEntries: input.skillEntries,
  });
  const sessionCodec = input.sessionCodec ?? adapter.sessionCodec ?? null;
  const interruptTarget = resolveInterruptTargets(agent.id, context);
  let firstAttemptResult: AdapterExecutionResult | null = null;

  try {
    const prepInput = {
      adapterType, runId, agent, config, context, agentMemoryBrief: input.agentMemoryBrief,
      excludedContextSectionIds: input.excludedContextSectionIds, authToken, sessionCodec,
      skillsDir: skills.skillsDir, desiredSkills: skills.desiredSkills, guardPolicy, onLog,
    };
    const prepared = await prepareHeartbeatAdapterExecution({ ...prepInput, runtime });
    const outcome = await executeWithUnknownSessionFreshRetry({
      context,
      initialResumedSessionId: prepared.resumeSessionId,
      cwd: prepared.cwd,
      onRetryLog: (message) => onLog("stdout", message),
      runAttempt: async ({ forceFreshSession }) => {
        let unregisterStdin: () => void = () => {};
        const attemptRuntime: AdapterRuntime = forceFreshSession
          ? { ...runtime, sessionId: null, sessionParams: null, sessionDisplayId: null }
          : runtime;
        const preparedExecution = forceFreshSession
          ? await prepareHeartbeatAdapterExecution({ ...prepInput, runtime: attemptRuntime, resumeSessionIdOverride: null })
          : prepared;
        const attemptCtx: ThinAdapterExecutionContext = {
          runId, agent, runtime: attemptRuntime, config, context, onLog,
          onActivity: input.onActivity, onMeta: input.onMeta,
          onSessionUpdate: input.onSessionUpdate, onSpawn: input.onSpawn, authToken,
          preparedExecution, signal: abortController.signal,
          onStdinReady: (write) => {
            unregisterStdin();
            unregisterStdin = registerOperatorInterruptStdinWriter({
              runId, write, agentHome: interruptTarget.agentHome, issueIds: interruptTarget.issueIds,
            });
          },
        };
        try {
          const result = await adapter.execute(attemptCtx);
          if (!forceFreshSession) firstAttemptResult = result;
          return result;
        } catch (err) {
          if (forceFreshSession && isChildProcessStartRejectedError(err) && err.decision.kind === "additional_start_blocked" && firstAttemptResult) {
            return { ...firstAttemptResult, clearSession: true };
          }
          throw err;
        } finally {
          unregisterStdin();
          unregisterStdin = () => {};
        }
      },
    });
    return outcome.result;
  } finally {
    if (activeAbortControllers.get(runId) === abortController) activeAbortControllers.delete(runId);
    input.signal?.removeEventListener("abort", onOuterAbort);
    await skills.cleanup();
  }
}
