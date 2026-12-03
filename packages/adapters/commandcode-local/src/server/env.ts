import {
  buildThinAdapterBaseEnv,
  resolveThinAdapterCwd,
} from "@paperclipai/adapter-utils";
import { asStringArray } from "@paperclipai/adapter-utils/server-utils";

export interface ResolvedWorkspace {
  cwd: string;
  workspaceCwd: string;
  workspaceSource: string;
}

/**
 * Resolve the effective working directory. A configured `cwd` overrides the
 * agent-home fallback; otherwise the heartbeat-provided workspace cwd wins.
 */
export function resolveEffectiveCwd(
  config: Record<string, unknown>,
  context: Record<string, unknown>,
): ResolvedWorkspace {
  const { cwd, workspaceCwd, workspaceSource } = resolveThinAdapterCwd(config, context);
  return { cwd, workspaceCwd, workspaceSource };
}

export interface CommandCodeRunEnv {
  /** Env merged with the Paperclip runtime context (used to spawn the child). */
  runtimeEnv: Record<string, string>;
  /** Paperclip-owned env subset, with secrets redacted, for logging/meta. */
  redactedEnv: Record<string, string>;
}

export interface BuildRunEnvParams {
  runId: string;
  agent: { id: string; companyId: string };
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  authToken?: string;
  workspace: ResolvedWorkspace;
}

/**
 * Build the environment for the `cmd` child process. Secrets carried in adapter
 * `env` are applied to the child but redacted in the returned log view.
 */
export function buildCommandCodeRunEnv(params: BuildRunEnvParams): CommandCodeRunEnv {
  const { runtimeEnv, redactedEnv } = buildThinAdapterBaseEnv({
    runId: params.runId,
    agent: params.agent,
    config: params.config,
    context: params.context,
    authToken: params.authToken,
  });
  return { runtimeEnv, redactedEnv };
}

export function resolveExtraArgs(config: Record<string, unknown>): string[] {
  const fromExtraArgs = asStringArray(config.extraArgs);
  return fromExtraArgs.length > 0 ? fromExtraArgs : asStringArray(config.args);
}

/** Build the Command Code permission flags for a run (`--yolo` or `--permission-mode auto-accept`). */
export function buildCommandCodePermissionArgs(dangerouslySkipPermissions: boolean): string[] {
  return dangerouslySkipPermissions ? ["--yolo"] : ["--permission-mode", "auto-accept"];
}

const RESERVED_VALUE_FLAGS = new Set([
  "--output-format", "--model", "-m", "--effort", "--max-turns",
  "--resume", "-r", "--session", "--permission-mode", "--config", "-p", "--print",
]);
const RESERVED_BOOL_FLAGS = new Set([
  "--", "--trust", "-t", "--skip-onboarding", "--no-auto-update", "--continue", "-c",
  "--no-session", "--yolo", "--auto-accept", "--dangerously-skip-permissions", "--plan", "--fork-session",
]);

export interface SanitizedExtraArgs {
  args: string[];
  dropped: string[];
}

/** Drop reserved flags from operator-provided extraArgs (`--flag value` and `--flag=value`). */
export function sanitizeCommandCodeExtraArgs(input: string[]): SanitizedExtraArgs {
  const out: string[] = [];
  const dropped: string[] = [];
  let i = 0;
  while (i < input.length) {
    const a = input[i];
    const flag = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (RESERVED_BOOL_FLAGS.has(flag)) {
      dropped.push(a);
      i += 1;
      continue;
    }
    if (RESERVED_VALUE_FLAGS.has(flag)) {
      dropped.push(a);
      if (!a.includes("=") && i + 1 < input.length && !input[i + 1].startsWith("-")) {
        dropped.push(input[i + 1]);
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    out.push(a);
    i += 1;
  }
  return { args: out, dropped };
}
