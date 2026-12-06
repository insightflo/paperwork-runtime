import {
  buildPaperclipEnv,
  buildPaperclipExecutionEnv,
  isPaperclipRuntimeEnvKey,
} from "./paperclip-env.js";

const SENSITIVE_ENV_KEY = /(key|token|secret|password|passwd|authorization|cookie)/i;

const CLAUDE_NESTING_ENV_EXACT = new Set([
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION",
  "CLAUDE_CODE_PARENT_SESSION",
]);

export interface ThinAdapterResolvedCwd {
  cwd: string;
  effectiveWorkspaceCwd: string;
  workspaceCwd: string;
  workspaceSource: string;
  configuredCwd: string;
}

export interface BuildThinAdapterBaseEnvInput {
  runId: string;
  agent: { id: string; companyId: string };
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  authToken?: string | null;
  inheritedEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  apiUrl?: string | null;
  fallbackCwd?: string;
}

export interface ThinAdapterBaseEnvResult {
  cwdInfo: ThinAdapterResolvedCwd;
  /** Paperclip + configured env map (before inherited process env merge). */
  env: Record<string, string>;
  /** Full sanitized spawn env including PATH and stripped inherited process env. */
  runtimeEnv: Record<string, string>;
  /** Secret-redacted view of `env` suitable for `onMeta.env`. */
  redactedEnv: Record<string, string>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry))
    : [];
}
function defaultPath(): string {
  return process.platform === "win32"
    ? "C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem"
    : "/usr/local/bin:/opt/homebrew/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin";
}

function isNestedAgentEnvKey(key: string): boolean {
  return isPaperclipRuntimeEnvKey(key) || key.startsWith("CLAUDECODE") || CLAUDE_NESTING_ENV_EXACT.has(key);
}

/** Remove inherited `PAPERCLIP_*` and `CLAUDECODE*` nesting vars before spawning a child CLI. */
export function stripNestedAdapterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!isNestedAgentEnvKey(key) && typeof value === "string") {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/** Resolve the effective working directory across workspace context and `config.cwd`. */
export function resolveThinAdapterCwd(
  config: Record<string, unknown>,
  context: Record<string, unknown>,
  fallbackCwd = process.cwd(),
): ThinAdapterResolvedCwd {
  const workspace = asRecord(context.paperclipWorkspace);
  const workspaceCwd = nonEmptyString(workspace.cwd) ?? "";
  const workspaceSource = nonEmptyString(workspace.source) ?? "";
  const configuredCwd = nonEmptyString(config.cwd) ?? "";
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  const effectiveWorkspaceCwd = useConfiguredInsteadOfAgentHome ? "" : workspaceCwd;
  const cwd = effectiveWorkspaceCwd || configuredCwd || fallbackCwd;
  return { cwd, effectiveWorkspaceCwd, workspaceCwd, workspaceSource, configuredCwd };
}

/** Redact secret-bearing env entries before reporting them in `onMeta.env`. */
export function redactAdapterEnv(env: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    redacted[key] = SENSITIVE_ENV_KEY.test(key) ? "***REDACTED***" : value;
  }
  return redacted;
}

/** Assemble sanitized Paperclip + config env and redacted meta env for a single adapter run. */
export function buildThinAdapterBaseEnv(input: BuildThinAdapterBaseEnvInput): ThinAdapterBaseEnvResult {
  const cwdInfo = resolveThinAdapterCwd(input.config, input.context, input.fallbackCwd);
  const workspace = asRecord(input.context.paperclipWorkspace);
  const missionOwnerTaskContext = asRecord(input.context.paperclipMissionOwnerTaskContext);
  const ownerTaskIssue = asRecord(missionOwnerTaskContext.ownerTaskIssue);
  const paperclipEnv: Record<string, string> = {
    ...buildPaperclipEnv(input.agent, { context: input.context, apiUrl: input.apiUrl }),
    PAPERCLIP_RUN_ID: input.runId,
  };

  const linkedIssueIds = Array.isArray(input.context.issueIds)
    ? input.context.issueIds.map(nonEmptyString).filter((v): v is string => v !== null)
    : [];
  const workspaceHints = recordArray(input.context.paperclipWorkspaces);
  const runtimeServiceIntents = recordArray(input.context.paperclipRuntimeServiceIntents);
  const runtimeServices = recordArray(input.context.paperclipRuntimeServices);

  const optionalEntries: Array<[string, string | null]> = [
    ["PAPERCLIP_TASK_ID", nonEmptyString(input.context.taskId) ?? nonEmptyString(input.context.issueId)],
    ["PAPERCLIP_WAKE_REASON", nonEmptyString(input.context.wakeReason)],
    ["PAPERCLIP_WAKE_COMMENT_ID", nonEmptyString(input.context.wakeCommentId) ?? nonEmptyString(input.context.commentId)],
    ["PAPERCLIP_APPROVAL_ID", nonEmptyString(input.context.approvalId)],
    ["PAPERCLIP_APPROVAL_STATUS", nonEmptyString(input.context.approvalStatus)],
    ["PAPERCLIP_LINKED_ISSUE_IDS", linkedIssueIds.length > 0 ? linkedIssueIds.join(",") : null],
    ["PAPERCLIP_WORKSPACE_CWD", cwdInfo.effectiveWorkspaceCwd || null],
    ["PAPERCLIP_WORKSPACE_SOURCE", cwdInfo.workspaceSource || null],
    ["PAPERCLIP_WORKSPACE_STRATEGY", nonEmptyString(workspace.strategy)],
    ["PAPERCLIP_WORKSPACE_ID", nonEmptyString(workspace.workspaceId)],
    ["PAPERCLIP_WORKSPACE_REPO_URL", nonEmptyString(workspace.repoUrl)],
    ["PAPERCLIP_WORKSPACE_REPO_REF", nonEmptyString(workspace.repoRef)],
    ["PAPERCLIP_WORKSPACE_BRANCH", nonEmptyString(workspace.branchName)],
    ["PAPERCLIP_WORKSPACE_WORKTREE_PATH", nonEmptyString(workspace.worktreePath)],
    ["AGENT_HOME", nonEmptyString(workspace.agentHome)],
    ["PAPERCLIP_WORKSPACES_JSON", workspaceHints.length > 0 ? JSON.stringify(workspaceHints) : null],
    ["PAPERCLIP_RUNTIME_SERVICE_INTENTS_JSON", runtimeServiceIntents.length > 0 ? JSON.stringify(runtimeServiceIntents) : null],
    ["PAPERCLIP_RUNTIME_SERVICES_JSON", runtimeServices.length > 0 ? JSON.stringify(runtimeServices) : null],
    ["PAPERCLIP_RUNTIME_PRIMARY_URL", nonEmptyString(input.context.paperclipRuntimePrimaryUrl)],
    ["PAPERCLIP_HUDDLE_CHANNEL_ID", nonEmptyString(input.context.channelId)],
    ["PAPERCLIP_HUDDLE_THREAD_ID", nonEmptyString(input.context.threadId)],
    ["PAPERCLIP_WORKFLOW_RUN_ID", nonEmptyString(input.context.workflowRunId)],
    ["PAPERCLIP_HUDDLE_SOURCE_STEP_ID", nonEmptyString(input.context.sourceStepId)],
    ["PAPERCLIP_ISSUE_ORIGIN_KIND", nonEmptyString(ownerTaskIssue.originKind)],
  ];
  for (const [key, value] of optionalEntries) {
    if (value) paperclipEnv[key] = value;
  }
  for (const [key, value] of Object.entries(input.extraEnv ?? {})) {
    if (typeof value === "string") paperclipEnv[key] = value;
  }

  const sanitizedConfigEnv = stripNestedAdapterEnv(asRecord(input.config.env) as NodeJS.ProcessEnv);
  const env = buildPaperclipExecutionEnv(paperclipEnv, sanitizedConfigEnv, input.authToken);
  const runtimeEnv: Record<string, string> = {
    ...stripNestedAdapterEnv(input.inheritedEnv ?? process.env),
    ...env,
  };
  if (!nonEmptyString(runtimeEnv.PATH) && !nonEmptyString(runtimeEnv.Path)) {
    runtimeEnv.PATH = defaultPath();
  }

  return { cwdInfo, env, runtimeEnv, redactedEnv: redactAdapterEnv(env) };
}
