import { describe, expect, it } from "vitest";
import {
  createNestedCliSpawnGuardHandler,
  detectNestedAgentCliCommand,
  type PiToolCallHandler,
} from "./nested-cli-spawn-guard.js";
import paperclipToolOutputBudget from "./tool-output-budget-extension.js";

describe("detectNestedAgentCliCommand", () => {
  it.each([
    ['pi -p "audit"', "pi"],
    ['pi --no-session -p "summarize"', "pi"],
    ['pi --mode json "hello"', "pi"],
    ['pi --mode=rpc "hello"', "pi"],
    ['pi --print "hello"', "pi"],
    ['timeout 120 pi -p "audit"', "pi"],
    ['FOO=1 env BAR=2 nohup pi --mode json -p "audit"', "pi"],
    ['/usr/local/bin/pi -p "audit"', "pi"],
    ['cd /tmp && pi -p "audit"', "pi"],
    ['ls; bash -c "pi -p audit"', "pi"],
    ['OUT=$(pi -p "hi")', "pi"],
    ['codex exec "fix bug"', "codex"],
    ['codex -m gpt-5.3-codex e "fix bug"', "codex"],
    ['codex -p "fix bug"', "codex"],
    ['claude -p "review"', "claude"],
    ['claude --print "review"', "claude"],
    ['devin "investigate"', "devin"],
    ['commandcode "implement"', "commandcode"],
    ['cc -p "implement"', "cc"],
    ['opencode run "test"', "opencode"],
  ])("blocks unmanaged nested CLI spawn: %s -> %s", (cmd, expectedCli) => {
    expect(detectNestedAgentCliCommand(cmd)).toBe(expectedCli);
  });

  it.each([
    "which pi",
    "pi --version",
    "pi --help",
    "pi --list-models",
    "pgrep -fl pi",
    'grep "pi -p" foo.ts',
    'rg "codex exec" src/',
    "pnpm test",
    "node script.mjs",
    "python3 analyze.py",
    "git status && git diff",
    "cat packages/adapters/pi-local/src/server/execute.ts",
    'echo "claude -p && codex exec"',
    "cc -o main main.c",
    "cc --version",
    "devin --version",
    "commandcode --help",
    "opencode --version",
  ])("allows benign command: %s", (cmd) => {
    expect(detectNestedAgentCliCommand(cmd)).toBeNull();
  });
});

describe("createNestedCliSpawnGuardHandler & extension registration", () => {
  it("blocks bash and powershell nested CLI spawns and ignores non-shell tools", async () => {
    const handler = createNestedCliSpawnGuardHandler({});
    const blocked = await handler({ toolName: "bash", input: { command: 'cd /tmp && pi -p "audit"' } });
    expect(blocked).toEqual({
      block: true,
      reason:
        "Blocked unmanaged nested CLI spawn (pi). Use harness_fanout (at depth 0) or complete the work inline instead of spawning raw agent subshells.",
    });

    const psBlocked = await handler({ toolName: "powershell", input: { command: 'codex exec "hi"' } });
    expect(psBlocked?.block).toBe(true);
    expect(psBlocked?.reason).toContain("(codex)");

    expect(await handler({ toolName: "bash", input: { command: "which pi && pnpm test" } })).toBeUndefined();
    expect(await handler({ toolName: "read", input: { command: 'pi -p "x"' } })).toBeUndefined();
  });

  it("respects PAPERWORK_BLOCK_NESTED_CLI_SPAWN=0 escape hatch", async () => {
    const handler = createNestedCliSpawnGuardHandler({ PAPERWORK_BLOCK_NESTED_CLI_SPAWN: "0" });
    expect(await handler({ toolName: "bash", input: { command: 'pi -p "audit"' } })).toBeUndefined();
  });

  it("wires tool_call guard inside tool-output-budget-extension for all pi_local runs", async () => {
    const registered: Record<string, unknown> = {};
    const pi = {
      on(eventName: string, fn: unknown) {
        registered[eventName] = fn;
      },
    };
    paperclipToolOutputBudget(pi as Parameters<typeof paperclipToolOutputBudget>[0]);
    expect(typeof registered.tool_call).toBe("function");
    expect(typeof registered.tool_result).toBe("function");

    const toolCall = registered.tool_call as PiToolCallHandler;
    const res = await toolCall({ toolName: "bash", input: { command: 'claude -p "hello"' } });
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("(claude)");

    // Gracefully ignores minimal test stubs without `.on`
    expect(() => paperclipToolOutputBudget({} as Parameters<typeof paperclipToolOutputBudget>[0])).not.toThrow();
  });
});
