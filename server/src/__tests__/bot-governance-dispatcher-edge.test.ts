import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { evaluateBotDispatch, evaluateChannelInvoke, evaluateTerminalCommand, type BotDispatchInput, type ChannelInvokeInput, type GovernanceDecision, type TerminalCommandInput } from "../services/bot-governance.js";
import { evaluateBotDispatchGovernance, evaluateChannelInvokeGovernance, evaluateTerminalCommandGovernance, resolveBotGovernanceEngine, resetBotGovernanceDispatcherForTests } from "../services/bot-governance-dispatcher.js";
import { resetBotGovernanceRustWarningsForTests } from "../services/bot-governance-rust-client.js";

// dispatcher 가 직접 잡는 "Rust 클라이언트 자체가 던지는 예외" 경로를 함께 검증하기 위해
// evaluateBotDispatchWithRust 만 실제 구현을 감싸는 스파이로 대체한다.
const mocks = vi.hoisted(() => ({
  spawnSyncMock: vi.fn(),
  rustDispatchMock: vi.fn(),
  actualRustDispatch: undefined as unknown as (input: BotDispatchInput) => GovernanceDecision,
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawnSync: mocks.spawnSyncMock,
}));
vi.mock("../services/bot-governance-rust-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/bot-governance-rust-client.js")>();
  mocks.actualRustDispatch = actual.evaluateBotDispatchWithRust;
  return { ...actual, evaluateBotDispatchWithRust: mocks.rustDispatchMock };
});
const spawnMock = mocks.spawnSyncMock as unknown as MockInstance;
const rustDispatchMock = mocks.rustDispatchMock as unknown as MockInstance;
const ENGINE_ENV = "BOT_GOVERNANCE_ENGINE";
const rustClientModeEnv = "PAPERWORK_BOT_GOVERNANCE_MODE";
const mockBin = "/tmp/mock-paperwork-bot";
let warn: MockInstance;

const actor = { callerUserId: "u-sales", callerTeamId: "team-sales", callerRole: "member", callerCompanyId: "company-a" } as const;
const dispatchDenied: BotDispatchInput = {
  ...actor, companyId: "company-a", kind: "personal", ownerUserId: "u-owner", teamId: null, callableBy: "self_only", status: "active",
};
const terminalDenied: TerminalCommandInput = {
  ...actor, companyId: "company-a", kind: "personal_terminal", ownerUserId: "u-owner", teamId: "team-sales", status: "active", action: "exec",
};
const channelDenied: ChannelInvokeInput = {
  ...actor, channelCompanyId: "company-a", channelMemberIds: ["u-sales", "bot-sales"], botId: "bot-sales", botCompanyId: "company-a",
  botKind: "team", botOwnerUserId: "u-lead", botTeamId: "team-sales", executionTarget: "worker_node", requestsCrossTeamSecrets: true,
};
const rustAllow = JSON.stringify({ allowed: true, requires_approval: false, effect: "allow", reason_code: "ok", message: "allowed" });
const malformedHelperOutputs: Array<[string, string]> = [
  ["empty stdout", ""],
  ["non-JSON", "not-json"],
  ["JSON null", "null"],
  ["JSON array", "[]"],
  ["effect/allowed mismatch", JSON.stringify({ allowed: false, requires_approval: false, effect: "allow", reason_code: "x", message: "mismatch" })],
  ["missing message", JSON.stringify({ allowed: false, requires_approval: false, effect: "deny", reason_code: "x" })],
  ["trailing comma", `${rustAllow.slice(0, -1)}, "extra": 1,}`],
];

const throwError = (props: Record<string, unknown>): never => { throw Object.assign(new Error("helper failed"), props); };
function spawnOk(stdout: string): Record<string, unknown> {
  return { status: 0, signal: null, stdout, stderr: "" };
}
function spawnError(message: string, props: Record<string, unknown> = {}): Record<string, unknown> {
  return { error: Object.assign(new Error(message), props), status: null, signal: null, stdout: "", stderr: "" };
}
function spawnExit(status: number, stderr: string): Record<string, unknown> {
  return { status, signal: null, stdout: "", stderr };
}
// 각 거부 입력을 정확히 한 번만 평가하고(스폰·경고 횟수 검증용) Node 결과와 리터럴 양쪽으로 대조한다.
function expectAllDenials(): void {
  const expected = [
    [evaluateBotDispatchGovernance(dispatchDenied), evaluateBotDispatch(dispatchDenied), { allowed: false, reason: "self_only_denied" }],
    [evaluateTerminalCommandGovernance(terminalDenied), evaluateTerminalCommand(terminalDenied), { allowed: false, reason: "personal_terminal_access_denied" }],
    [evaluateChannelInvokeGovernance(channelDenied), evaluateChannelInvoke(channelDenied), { allowed: false, reason: "cross_team_secrets_denied", requiresOwnerApproval: false, crossTeamSecretsAllowed: false }],
  ] as const;
  for (const [actual, node, literal] of expected) {
    expect(actual).toEqual(node);
    expect(actual).toEqual(literal);
  }
}
function expectAllRustAllow(): void {
  expect(evaluateBotDispatchGovernance(dispatchDenied)).toEqual({ allowed: true, reason: "ok" });
  expect(evaluateTerminalCommandGovernance(terminalDenied)).toEqual({ allowed: true, reason: "ok" });
  expect(evaluateChannelInvokeGovernance(channelDenied)).toEqual({ allowed: true, reason: "ok", requiresOwnerApproval: false, crossTeamSecretsAllowed: false });
}
function expectNodeDecisionWarnings(count = 3): void {
  expect(warn).toHaveBeenCalledTimes(count);
  for (const call of warn.mock.calls) {
    const text = String(call[0]);
    expect(text).toContain("using Node decision");
    expect(text).not.toContain("parity diff");
    expect(text).not.toContain("fallback to Node");
  }
}

beforeEach(() => {
  spawnMock.mockReset();
  rustDispatchMock.mockReset();
  rustDispatchMock.mockImplementation((input: BotDispatchInput) => mocks.actualRustDispatch(input));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetBotGovernanceRustWarningsForTests();
  resetBotGovernanceDispatcherForTests();
  vi.stubEnv("PAPERWORK_BOT_BIN", mockBin);
  vi.stubEnv(ENGINE_ENV, "");
});

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("BOT_GOVERNANCE_ENGINE edge values", () => {
  it.each([
    ["\tShAdOw\r\n", "shadow"], [" \u00a0RUST\u00a0 ", "rust"], ["NODE", "node"], [undefined, "node"],
    ["rusty", "node"], ["shadow,rust", "node"], ["ＲＵＳＴ", "node"], ["0", "node"],
  ])('env %j resolves to %s', (value, expected) => {
    vi.stubEnv(ENGINE_ENV, value);
    expect(resolveBotGovernanceEngine()).toBe(expected);
  });

  it("keeps unknown env values on the Node path with denials intact and warns once per normalized value", () => {
    spawnMock.mockReturnValue(spawnOk(rustAllow));
    for (const variant of [" BOGUS ", "bogus", "Bogus\t"]) {
      vi.stubEnv(ENGINE_ENV, variant);
      expectAllDenials();
    }
    expect(spawnMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"bogus"'));
  });
});

describe("strict Rust SSOT engine behavior", () => {
  it.each(["shadow", "rust"])("returns Rust decisions in %s mode even when Node would deny", (engine) => {
    vi.stubEnv(ENGINE_ENV, engine);
    spawnMock.mockReturnValue(spawnOk(rustAllow));
    expectAllRustAllow();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expect(spawnMock).toHaveBeenCalledWith(mockBin, ["eval-policy"], expect.objectContaining({ encoding: "utf8", input: expect.any(String) }));
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("shadow engine edge cases", () => {
  beforeEach(() => vi.stubEnv(ENGINE_ENV, "shadow"));

  it.each([
    ["spawn error", spawnError("spawn failed", { code: "ENOENT" })],
    ["non-zero exit", spawnExit(2, "boom")],
    ["timeout", spawnError("timed out", { code: "ETIMEDOUT" })],
    ["buffer overflow", spawnError("maxBuffer exceeded", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })],
  ])("preserves the exact Node denial when the strict Rust client cannot complete (%s) and restores the client mode env", (_label, result) => {
    vi.stubEnv(rustClientModeEnv, "node");
    spawnMock.mockReturnValue(result);
    expectAllDenials();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expectNodeDecisionWarnings();
    expect(process.env[rustClientModeEnv]).toBe("node");
  });

  it.each(malformedHelperOutputs)("preserves the exact Node denial on malformed helper output (%s) without a divergence record", (_label, stdout) => {
    spawnMock.mockReturnValue(spawnOk(stdout));
    expectAllDenials();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expectNodeDecisionWarnings();
  });

  it("uses a Rust allow without a legacy shadow parity warning", () => {
    spawnMock.mockReturnValue(spawnOk(rustAllow));
    const first = evaluateBotDispatchGovernance(dispatchDenied);
    const second = evaluateBotDispatchGovernance(dispatchDenied);
    expect(first).toEqual({ allowed: true, reason: "ok" });
    expect(second).toEqual(first);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("applies Rust approval flags when Rust answers require_approval for a Node denial", () => {
    spawnMock.mockReturnValue(spawnOk(JSON.stringify({ allowed: false, requires_approval: true, effect: "require_approval", reason_code: "owner_approval_required", message: "" })));
    expect(evaluateChannelInvokeGovernance(channelDenied)).toEqual({
      allowed: false, reason: "owner_approval_required", requiresOwnerApproval: true, crossTeamSecretsAllowed: false,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not spawn for inputs the Rust payload cannot represent and still returns the Node decision", () => {
    const loneSurrogate = { ...dispatchDenied, callerUserId: "\ud800" } as BotDispatchInput;
    const actual = evaluateBotDispatchGovernance(loneSurrogate);
    expect(actual).toEqual(evaluateBotDispatch(loneSurrogate));
    expect(actual).toEqual({ allowed: false, reason: "self_only_denied" });
    expect(spawnMock).not.toHaveBeenCalled();
    expectNodeDecisionWarnings(1);
  });
});

describe("rust engine fail-closed edge cases", () => {
  beforeEach(() => vi.stubEnv(ENGINE_ENV, "rust"));

  it.each([
    ["non-zero exit", spawnExit(1, "boom")],
    ["signal-kill exit", { status: null, signal: "SIGKILL", stdout: "", stderr: "" }],
    ["timeout", spawnError("timed out", { code: "ETIMEDOUT" })],
    ["spawn error", spawnError("spawn failed", { code: "ENOENT" })],
  ])("never upgrades a Node denial to allow when the strict client %s", (_label, result) => {
    spawnMock.mockReturnValue(result);
    expectAllDenials();
    expect(spawnMock).toHaveBeenCalledTimes(3);
    expectNodeDecisionWarnings();
  });

  it.each(malformedHelperOutputs)(
    "never upgrades a Node denial to allow on malformed helper output %s",
    (_label, stdout) => {
      spawnMock.mockReturnValue(spawnOk(stdout));
      expectAllDenials();
      expect(spawnMock).toHaveBeenCalledTimes(3);
      expectNodeDecisionWarnings();
    },
  );

  it.each([
    ["Error with code", () => throwError({ code: "EPIPE" }), "Error:EPIPE"],
    ["non-Error value", () => { throw "rust bridge exploded"; }, "unknown"],
  ])("falls back to the Node denial when the Rust client itself throws (%s) and restores the mode env", (_label, impl, detail) => {
    rustDispatchMock.mockImplementation(impl);
    vi.stubEnv(rustClientModeEnv, "shadow");
    expect(evaluateBotDispatchGovernance(dispatchDenied)).toEqual({ allowed: false, reason: "self_only_denied" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`engine=rust threw for bot_dispatch (${detail}); using Node decision`));
    expect(process.env[rustClientModeEnv]).toBe("shadow");
    delete process.env[rustClientModeEnv];
    rustDispatchMock.mockImplementation(() => { throw 42; });
    expect(evaluateBotDispatchGovernance(dispatchDenied)).toEqual({ allowed: false, reason: "self_only_denied" });
    expect(process.env[rustClientModeEnv]).toBeUndefined();
  });
});
