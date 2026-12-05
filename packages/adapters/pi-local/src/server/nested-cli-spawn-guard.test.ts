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
    ['echo "$(pi -p hi)"', "pi"],
    ['echo "`pi -p hi`"', "pi"],
    ['echo "$(bash -c \'codex exec fix\')"', "codex"],
    ['OUT="prefix $(/home/opc/.npm-global/bin/pi -p audit)"', "pi"],
    ['echo "$(pi -p "hello world")"', "pi"],
    ['bash -ec "pi -p hi"', "pi"],
    ['bash -c -- "pi -p hi"', "pi"],
    ['dash -xec "codex exec fix"', "codex"],
    ['ash -lc -- "claude -p review"', "claude"],
    ['eval "pi -p hi"', "pi"],
    ["eval 'codex exec fix'", "codex"],
    ['eval -- "claude -p review"', "claude"],
    ['npx -y @earendil-works/pi-coding-agent -p "hi"', "pi"],
    ['npx --yes --package=@earendil-works/pi-coding-agent pi --mode json "hi"', "pi"],
    ['pnpx -p @anthropic-ai/claude-code claude --print "hi"', "claude"],
    ['npx -y @anthropic-ai/claude-code -p "hi"', "claude"],
    ['npx -y @openai/codex exec "fix"', "codex"],
    ['npx -y opencode-ai run "test"', "opencode"],
    ['cat <<EOF\nhello $(pi -p hi)\nEOF', "pi"],
    ['cat <<-EOF\n\tignored\n\tEOF\npi -p "real"', "pi"],
    ['cat <<< "$(pi -p hi)"', "pi"],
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
    'git commit -m "block \\$(pi -p) and \\`codex exec\\`"',
    'git commit -m \'block $(pi -p) and `codex exec`\'',
    "git commit -m \"$(cat <<'EOF'\nfix: guard\n\nBlocks pi -p calls\nEOF\n)\"",
    "cat <<'EOF' > doc.md\nDo not run:\npi -p \"hello\"\nEOF",
    "cat <<'EOF' > report.md\ndevin worker summary\nEOF",
    'cat <<EOF > doc.md\npi -p "hello"\ndevin summary\nEOF',
    'cat <<-EOF\n\tpi -p "hello"\n\tdevin summary\n\tEOF',
    "cat <<\\EOF\n$(pi -p hi)\nEOF",
    'cat <<EOF\nhello \\$(pi -p hi)\nEOF',
    'cat <<< "pi -p hi"',
    "npx -y @earendil-works/pi-coding-agent --version",
    'bash script.sh -c "pi -p hi"',
    'bash -- "pi -p hi"',
  ])("allows benign command: %s", (cmd) => {
    expect(detectNestedAgentCliCommand(cmd)).toBeNull();
  });

  it("caps scanner recursion on deeply nested command substitutions, parens, heredocs, and quotes without throwing", () => {
    expect(detectNestedAgentCliCommand(`${"$(".repeat(5000)}pi -p hi`)).toBe("pi");
    expect(detectNestedAgentCliCommand(`${"(".repeat(5000)}pi -p hi`)).toBe("pi");
    expect(detectNestedAgentCliCommand(`echo "${"$(".repeat(5000)}pi -p hi`)).toBe("pi");
    const nestedHeredocs = `${Array.from({ length: 3000 }, (_, i) => `cat <<E${i}\n$(`).join("")}pi -p hi`;
    expect(() => detectNestedAgentCliCommand(nestedHeredocs)).not.toThrow();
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
