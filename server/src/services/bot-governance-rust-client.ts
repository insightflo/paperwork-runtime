import { spawnSync } from "node:child_process";
import path from "node:path";
import type {
  BotDispatchInput,
  ChannelDecision,
  ChannelInvokeInput,
  GovernanceDecision,
  TerminalCommandInput,
} from "./bot-governance.js";
import { resolveRustBinary } from "./rust-binary-resolver.js";
import { hasLoneSurrogate } from "./tool-hygiene-core-client.js";

// paperwork-bot eval-policy 동기 Rust SSOT 브리지. TS 이중 구현은 제거됨
// (archive/ts-engines-pre-rust-removal-20261129). 스폰/종료/JSON/shape 오류는 폴백 없이 즉시 실패한다.

const EVAL_TIMEOUT_MS = 10_000;
const EVAL_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export function resolvePaperworkBotBin(configured: string | undefined = process.env.PAPERWORK_BOT_BIN): string | null {
  const trimmed = configured?.trim() ?? "";
  if (trimmed) {
    if (!path.isAbsolute(trimmed) || trimmed.includes("\0")) {
      throw new Error(`[rust-ssot] Invalid PAPERWORK_BOT_BIN: expected absolute path, got "${trimmed}"`);
    }
    return trimmed;
  }
  return resolveRustBinary("PAPERWORK_BOT_BIN", "bot-runtime", "paperwork-bot");
}

interface RustGovernanceDecision {
  allowed: boolean;
  requires_approval: boolean;
  effect: "allow" | "deny" | "require_approval";
  reason_code: string;
  message: string;
}

export function resetBotGovernanceRustWarningsForTests(): void {}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRustDecision(value: unknown): RustGovernanceDecision | null {
  if (!isObjectRecord(value)) return null;
  const effect = value.effect;
  const decision = {
    allowed: value.allowed,
    requires_approval: value.requires_approval,
    effect,
    reason_code: value.reason_code,
    message: value.message,
  };
  if (typeof decision.allowed !== "boolean" || typeof decision.requires_approval !== "boolean") return null;
  if (effect !== "allow" && effect !== "deny" && effect !== "require_approval") return null;
  if (typeof decision.reason_code !== "string" || typeof decision.message !== "string") return null;
  if ((effect === "allow") !== decision.allowed) return null;
  if ((effect === "require_approval") !== decision.requires_approval) return null;
  return decision as RustGovernanceDecision;
}

function serializePayload(payload: unknown): string {
  try {
    const serialized = JSON.stringify(payload, (_key, value) => {
      if (typeof value === "string" && hasLoneSurrogate(value)) throw new Error("lone_surrogate_input");
      return value;
    });
    if (typeof serialized !== "string") throw new Error("non_json_safe_input");
    return serialized;
  } catch (error) {
    const reason = error instanceof Error && error.message === "lone_surrogate_input" ? "lone_surrogate_input" : "non_json_safe_input";
    throw new Error(`[paperwork-bot] ${reason}`);
  }
}

function runRustPolicy(payload: unknown): RustGovernanceDecision {
  const bin = resolvePaperworkBotBin();
  if (bin === null) throw new Error("[paperwork-bot] bin_unavailable");
  const result = spawnSync(bin, ["eval-policy"], {
    input: serializePayload(payload),
    encoding: "utf8",
    timeout: EVAL_TIMEOUT_MS,
    maxBuffer: EVAL_MAX_BUFFER_BYTES,
  });
  if (result.error) {
    throw new Error(`[paperwork-bot] spawn_error (eval-policy): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? "").trim();
    throw new Error(stderr || `[paperwork-bot] exit_${result.status ?? "signal"} (eval-policy)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(result.stdout));
  } catch {
    throw new Error("[paperwork-bot] bad_json (eval-policy)");
  }
  const decision = parseRustDecision(parsed);
  if (decision === null) throw new Error("[paperwork-bot] bad_shape (eval-policy)");
  return decision;
}

function evaluateStrict<T extends GovernanceDecision>(
  action: string,
  buildPayload: () => unknown | null,
  mapRust: (decision: RustGovernanceDecision) => T,
): T {
  const payload = buildPayload();
  if (payload === null) throw new Error(`[paperwork-bot] unsupported_input (${action})`);
  return mapRust(runRustPolicy(payload));
}

function derivedBotScope(kind: string): { callableBy: string; dataScope: string } {
  if (kind === "personal") return { callableBy: "self_only", dataScope: "self" };
  if (kind === "team") return { callableBy: "team", dataScope: "team" };
  return { callableBy: "company", dataScope: "company" };
}

function botOwnerForRust(ownerUserId: string | null | undefined, kind: string): string | null {
  if (typeof ownerUserId === "string" && ownerUserId.trim().length > 0) return ownerUserId;
  return kind === "personal" ? "" : null;
}

function botDescriptor(input: {
  botId: string;
  companyId: string;
  ownerUserId: string | null | undefined;
  teamId: string | null | undefined;
  kind: string;
  callableBy?: string;
  dataScope?: string;
  status: string;
}): Record<string, unknown> | null {
  const owner = botOwnerForRust(input.ownerUserId, input.kind);
  if (owner === null) return null;
  const derived = derivedBotScope(input.kind);
  return {
    bot_id: input.botId,
    company_id: input.companyId,
    owner_user_id: owner,
    team_id: input.teamId ?? null,
    kind: input.kind,
    callable_by: input.callableBy ?? derived.callableBy,
    data_scope: input.dataScope ?? derived.dataScope,
    status: input.status,
    requires_approval: false,
  };
}

function botDispatchPayload(input: BotDispatchInput): Record<string, unknown> | null {
  const bot = botDescriptor({
    botId: "bot-dispatch-eval",
    companyId: input.companyId,
    ownerUserId: input.ownerUserId,
    teamId: input.teamId,
    kind: input.kind,
    callableBy: input.callableBy,
    status: input.status,
  });
  return bot === null ? null : {
    action: "bot_dispatch",
    actor: {
      company_id: input.callerCompanyId,
      user_id: input.callerUserId,
      team_id: input.callerTeamId,
      role: input.callerRole,
    },
    bot,
  };
}

function terminalPayload(input: TerminalCommandInput): Record<string, unknown> | null {
  const hasBotContext = input.botKind != null
    || input.botOwnerUserId != null
    || input.botTeamId != null
    || input.botCompanyId != null
    || input.botApproved === true
    || input.explicitOwnerContext === true;
  if (input.botKind == null && hasBotContext) return null;
  const botActor = input.botKind == null ? null : {
    bot_kind: input.botKind,
    bot_company_id: input.botCompanyId ?? "",
    bot_owner_user_id: input.botOwnerUserId ?? null,
    bot_team_id: input.botTeamId ?? null,
    bot_approved: input.botApproved === true,
    explicit_owner_context: input.explicitOwnerContext === true,
  };
  return {
    action: "terminal_command",
    actor: {
      company_id: input.callerCompanyId,
      user_id: input.callerUserId,
      team_id: input.callerTeamId,
      role: input.callerRole,
    },
    terminal_company_id: input.companyId,
    terminal_owner_user_id: input.ownerUserId ?? (input.kind === "personal_terminal" ? "" : "worker-node"),
    terminal_team_id: input.teamId,
    terminal_active: input.status === "active",
    command: input.action === "exec" ? "exec" : "",
    requires_approval: false,
    dangerous: false,
    terminal_kind: input.kind,
    terminal_action: input.action,
    bot_actor: botActor,
  };
}

function channelPayload(input: ChannelInvokeInput): Record<string, unknown> | null {
  const bot = botDescriptor({
    botId: input.botId,
    companyId: input.botCompanyId,
    ownerUserId: input.botOwnerUserId,
    teamId: input.botTeamId,
    kind: input.botKind,
    status: "active",
  });
  return bot === null ? null : {
    action: "channel_invoke",
    actor: {
      company_id: input.callerCompanyId,
      user_id: input.callerUserId,
      team_id: input.callerTeamId,
      role: input.callerRole,
    },
    bot,
    channel_company_id: input.channelCompanyId,
    channel_team_id: input.botTeamId ?? input.callerTeamId,
    requires_approval: false,
    channel_member_ids: input.channelMemberIds,
    execution_target: input.executionTarget,
    owner_approved: input.ownerApproved === true,
    requests_cross_team_secrets: input.requestsCrossTeamSecrets === true,
  };
}

function governanceFromRust(decision: RustGovernanceDecision): GovernanceDecision {
  return { allowed: decision.allowed, reason: decision.reason_code };
}

export function evaluateBotDispatchWithRust(input: BotDispatchInput): GovernanceDecision {
  return evaluateStrict("bot_dispatch", () => botDispatchPayload(input), governanceFromRust);
}

export function evaluateTerminalCommandWithRust(input: TerminalCommandInput): GovernanceDecision {
  return evaluateStrict("terminal_command", () => terminalPayload(input), governanceFromRust);
}

export function evaluateChannelInvokeWithRust(input: ChannelInvokeInput): ChannelDecision {
  return evaluateStrict(
    "channel_invoke",
    () => channelPayload(input),
    (decision) => ({
      allowed: decision.allowed,
      reason: decision.reason_code,
      requiresOwnerApproval: decision.requires_approval,
      crossTeamSecretsAllowed: false,
    }),
  );
}
