import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BotDispatchInput,
  ChannelInvokeInput,
  TerminalCommandInput,
} from "../services/bot-governance.js";
import {
  evaluateBotDispatchWithRust,
  evaluateChannelInvokeWithRust,
  evaluateTerminalCommandWithRust,
  resolvePaperworkBotBin,
} from "../services/bot-governance-rust-client.js";

/** Strict paperwork-bot Rust SSOT wiring tests — the TS governance functions are never a fallback. */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "target/release/paperwork-bot");

let dir: string;
let cannedBin: string;
let failingBin: string;
let inputCapture: string;
let subcommandCapture: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

function cannedDecision(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    allowed: true,
    requires_approval: false,
    effect: "allow",
    reason_code: "ok",
    message: "allowed",
    ...overrides,
  });
}

const CANNED_SCRIPT = `echo "$1" > "$BOT_SUBCOMMAND_CAPTURE"
cat > "$BOT_INPUT_CAPTURE"
if [ -n "$BOT_CANNED" ]; then
  printf '%s' "$BOT_CANNED"
else
  printf '%s' '${cannedDecision()}'
fi`;

const dispatchInput: BotDispatchInput = {
  callerUserId: "u-sales", callerTeamId: "team-sales", callerRole: "member", callerCompanyId: "company-a",
  companyId: "company-a", kind: "company", ownerUserId: "u-owner", teamId: null,
  callableBy: "company", status: "active",
};

const terminalInput: TerminalCommandInput = {
  callerUserId: "u-owner", callerTeamId: "team-sales", callerRole: "member", callerCompanyId: "company-a",
  companyId: "company-a", kind: "personal_terminal", ownerUserId: "u-owner", teamId: "team-sales",
  status: "active", action: "exec", botKind: null, botOwnerUserId: null, botTeamId: null,
  botApproved: false, botCompanyId: null, explicitOwnerContext: false,
};

const channelInput: ChannelInvokeInput = {
  callerUserId: "u-sales", callerTeamId: "team-sales", callerRole: "member", callerCompanyId: "company-a",
  channelCompanyId: "company-a", channelMemberIds: ["u-sales", "bot-sales"], botId: "bot-sales",
  botCompanyId: "company-a", botKind: "team", botOwnerUserId: "u-lead", botTeamId: "team-sales",
  executionTarget: "worker_node", ownerApproved: false, requestsCrossTeamSecrets: false,
};

async function payloadFromCapture(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(inputCapture, "utf8")) as Record<string, unknown>;
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--locked", "--manifest-path", path.join(repoRoot, "crates/bot-runtime/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "bot-governance-rust-wiring-"));
  inputCapture = path.join(dir, "input.json");
  subcommandCapture = path.join(dir, "subcommand.txt");
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv("PAPERWORK_BOT_BIN", cannedBin);
  vi.stubEnv("BOT_CANNED", "");
  vi.stubEnv("BOT_INPUT_CAPTURE", inputCapture);
  vi.stubEnv("BOT_SUBCOMMAND_CAPTURE", subcommandCapture);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bot-governance-rust-client strict Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERWORK_BOT_BIN is unset", () => {
    vi.stubEnv("PAPERWORK_BOT_BIN", "");
    expect(evaluateBotDispatchWithRust(dispatchInput)).toEqual({ allowed: true, reason: "ok" });
    expect(evaluateTerminalCommandWithRust(terminalInput)).toEqual({ allowed: true, reason: "terminal_command_allowed" });
    expect(evaluateChannelInvokeWithRust(channelInput)).toEqual({
      allowed: true,
      reason: "channel_invoke_allowed",
      requiresOwnerApproval: false,
      crossTeamSecretsAllowed: false,
    });
  });

  it("uses an explicit binary directly and sends the translated bot_dispatch payload", async () => {
    vi.stubEnv("BOT_CANNED", cannedDecision({
      allowed: false,
      effect: "deny",
      reason_code: "not_bot_owner",
      message: "denied",
    }));
    expect(evaluateBotDispatchWithRust(dispatchInput)).toEqual({ allowed: false, reason: "not_bot_owner" });
    expect((await readFile(subcommandCapture, "utf8")).trim()).toBe("eval-policy");
    expect(await payloadFromCapture()).toMatchObject({
      action: "bot_dispatch",
      actor: { company_id: "company-a", user_id: "u-sales", team_id: "team-sales", role: "member" },
      bot: {
        company_id: "company-a",
        owner_user_id: "u-owner",
        kind: "company",
        callable_by: "company",
        data_scope: "company",
        status: "active",
        requires_approval: false,
      },
    });
  });

  it("sends terminal_command payloads with the bot actor context", async () => {
    vi.stubEnv("BOT_CANNED", cannedDecision({ reason_code: "terminal_command_allowed" }));
    const input: TerminalCommandInput = {
      ...terminalInput,
      callerUserId: "u-service",
      botKind: "personal",
      botOwnerUserId: "u-owner",
      botTeamId: null,
      botCompanyId: "company-a",
      explicitOwnerContext: true,
    };
    expect(evaluateTerminalCommandWithRust(input)).toEqual({ allowed: true, reason: "terminal_command_allowed" });
    expect(await payloadFromCapture()).toMatchObject({
      action: "terminal_command",
      terminal_company_id: "company-a",
      terminal_owner_user_id: "u-owner",
      terminal_active: true,
      terminal_kind: "personal_terminal",
      terminal_action: "exec",
      bot_actor: {
        bot_kind: "personal",
        bot_company_id: "company-a",
        bot_owner_user_id: "u-owner",
        explicit_owner_context: true,
      },
    });
  });

  it("sends channel_invoke payloads and maps approval state", async () => {
    vi.stubEnv("BOT_CANNED", cannedDecision({
      allowed: false,
      requires_approval: true,
      effect: "require_approval",
      reason_code: "personal_terminal_requires_owner_approval",
    }));
    expect(evaluateChannelInvokeWithRust(channelInput)).toEqual({
      allowed: false,
      reason: "personal_terminal_requires_owner_approval",
      requiresOwnerApproval: true,
      crossTeamSecretsAllowed: false,
    });
    expect(await payloadFromCapture()).toMatchObject({
      action: "channel_invoke",
      channel_company_id: "company-a",
      channel_member_ids: ["u-sales", "bot-sales"],
      execution_target: "worker_node",
      owner_approved: false,
      requests_cross_team_secrets: false,
      bot: {
        bot_id: "bot-sales",
        company_id: "company-a",
        owner_user_id: "u-lead",
        team_id: "team-sales",
        kind: "team",
      },
    });
  });

  it.each([
    ["not-json", /bad_json \(eval-policy\)/],
    [JSON.stringify({ allowed: "yes" }), /bad_shape \(eval-policy\)/],
    [cannedDecision({ effect: "deny" }), /bad_shape \(eval-policy\)/],
  ] as const)("fails closed on malformed helper output %s", (stdout, errorPattern) => {
    vi.stubEnv("BOT_CANNED", stdout);
    expect(() => evaluateBotDispatchWithRust(dispatchInput)).toThrow(errorPattern);
    expect(() => evaluateBotDispatchWithRust(dispatchInput)).toThrow(errorPattern);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv("PAPERWORK_BOT_BIN", failingBin);
    expect(() => evaluateTerminalCommandWithRust(terminalInput)).toThrow(/boom/);
  });

  it("fails closed on a missing explicit binary path", () => {
    vi.stubEnv("PAPERWORK_BOT_BIN", path.join(dir, "does-not-exist"));
    expect(() => evaluateBotDispatchWithRust(dispatchInput)).toThrow(/spawn_error \(eval-policy\)/);
  });

  it("fails closed on relative or NUL-containing env paths", () => {
    vi.stubEnv("PAPERWORK_BOT_BIN", "paperwork-bot");
    expect(() => evaluateBotDispatchWithRust(dispatchInput)).toThrow(/Invalid PAPERWORK_BOT_BIN/);
    expect(() => resolvePaperworkBotBin("/tmp/paperwork-bot\0bad")).toThrow(/Invalid PAPERWORK_BOT_BIN/);
  });

  it("validates explicit resolver paths without treating invalid input as null fallback", () => {
    expect(resolvePaperworkBotBin(` ${cannedBin} `)).toBe(cannedBin);
    expect(() => resolvePaperworkBotBin("paperwork-bot")).toThrow(/Invalid PAPERWORK_BOT_BIN/);
  });

  it("fails closed before spawning for unsupported or non-JSON-safe inputs", async () => {
    await rm(inputCapture, { force: true });
    expect(() => evaluateBotDispatchWithRust({ ...dispatchInput, ownerUserId: null }))
      .toThrow(/unsupported_input \(bot_dispatch\)/);
    expect(() => evaluateTerminalCommandWithRust({ ...terminalInput, botOwnerUserId: "u-owner", explicitOwnerContext: true }))
      .toThrow(/unsupported_input \(terminal_command\)/);
    expect(() => evaluateBotDispatchWithRust({ ...dispatchInput, ownerUserId: "\uD800" }))
      .toThrow(/lone_surrogate_input/);
    expect(existsSync(inputCapture)).toBe(false);
  });

  it("uses the real release binary for the three governance actions", () => {
    vi.stubEnv("PAPERWORK_BOT_BIN", rustBin);
    expect(evaluateBotDispatchWithRust(dispatchInput).allowed).toBe(true);
    expect(evaluateTerminalCommandWithRust(terminalInput).allowed).toBe(true);
    expect(evaluateChannelInvokeWithRust(channelInput).allowed).toBe(true);
  });
});
