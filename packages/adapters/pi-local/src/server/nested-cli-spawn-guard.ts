import path from "node:path";

export type PiToolCallEvent = { toolName?: unknown; input?: { command?: unknown } | unknown };
export type PiToolCallBlockResult = { block: true; reason: string };
export type PiToolCallHandler = (event: PiToolCallEvent) => Promise<PiToolCallBlockResult | undefined> | PiToolCallBlockResult | undefined;

const ENV_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
const WRAPPER_ARG_FLAGS = new Set(["-u", "-C", "-S", "-n", "-k", "-s", "-o", "-e", "-i"]);
const CODEX_VAL_FLAGS = new Set(["-m", "--model", "-c", "--config", "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd", "--profile"]);
const METADATA_FLAGS = new Set(["-v", "--version", "-h", "--help"]);
const AGENT_PROMPT_FLAGS = new Set(["-p", "--print", "--no-session", "--yolo", "--dangerously-skip-permissions", "--output-format"]);
const CLI_NAME = (tok: string) => path.posix.basename(tok.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();

function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [], cur = "", inToken = false, quote: "'" | '"' | null = null;
  const pushSeg = () => {
    if (inToken) { tokens.push(cur); cur = ""; inToken = false; }
    if (tokens.length > 0) { segments.push(tokens); tokens = []; }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!, next = command[i + 1];
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (ch === "\\" && next !== undefined) { cur += next; inToken = true; i += 1; continue; }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if ((ch === "$" && next === "(") || ch === "`") { pushSeg(); if (ch === "$") i += 1; }
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (ch === "$" && next === "(") { pushSeg(); i += 1; continue; }
    if (";\n\r`()&|".includes(ch)) { pushSeg(); if ((ch === "&" || ch === "|") && next === ch) i += 1; continue; }
    if (/\s/.test(ch)) { if (inToken) { tokens.push(cur); cur = ""; inToken = false; } continue; }
    cur += ch; inToken = true;
  }
  pushSeg();
  return segments;
}

function stripWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!, base = CLI_NAME(tok);
    if (ENV_VAR_ASSIGN_RE.test(tok) || base === "nohup" || base === "command" || base === "exec" || base === "time") { i += 1; continue; }
    if (base === "env" || base === "nice" || base === "stdbuf" || base === "caffeinate" || base === "timeout") {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!; i += 1;
        if (WRAPPER_ARG_FLAGS.has(flag) && i < tokens.length) i += 1;
      }
      if (base === "timeout" && i < tokens.length && /^\d+(\.\d+)?[smhd]?$/.test(tokens[i]!)) i += 1;
      continue;
    }
    if (base === "npx" || base === "pnpx" || base === "bunx") {
      i += 1; while (i < tokens.length && tokens[i]!.startsWith("-")) i += 1; continue;
    }
    break;
  }
  return tokens.slice(i);
}

function firstPositional(args: string[], valFlags: ReadonlySet<string>): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return args[i + 1] ?? null;
    if (a.startsWith("-")) { if (valFlags.has(a) && !a.includes("=")) i += 1; continue; }
    return a;
  }
  return null;
}

function matchAgentCli(tokens: string[]): string | null {
  if (tokens.length === 0) return null;
  const cli = CLI_NAME(tokens[0]!), args = tokens.slice(1);
  if ((cli === "sh" || cli === "bash" || cli === "zsh") && args.length >= 2) {
    const cIdx = args.findIndex((a) => a === "-c" || a === "-lc" || a === "-ic");
    if (cIdx >= 0 && args[cIdx + 1]) return detectNestedAgentCliCommand(args[cIdx + 1]!);
  }
  if (cli === "pi") {
    const nonInteractiveMode = args.some((a, idx) => a === "--mode=json" || a === "--mode=rpc" || (a === "--mode" && (args[idx + 1] === "json" || args[idx + 1] === "rpc")));
    return args.some((a) => a === "-p" || a === "--print" || a === "--no-session") || nonInteractiveMode ? "pi" : null;
  }
  if (cli === "codex") {
    const sub = firstPositional(args, CODEX_VAL_FLAGS);
    return sub === "exec" || sub === "e" || args.includes("-p") || args.includes("--print") ? "codex" : null;
  }
  if (cli === "claude") return args.includes("-p") || args.includes("--print") ? "claude" : null;
  if (cli === "devin" || cli === "commandcode") return args.length === 1 && METADATA_FLAGS.has(args[0]!) ? null : cli;
  if (cli === "cc") return args.some((a) => AGENT_PROMPT_FLAGS.has(a) || a.startsWith("--output-format=")) ? "cc" : null;
  if (cli === "opencode") return firstPositional(args, new Set(["-m", "--model"])) === "run" ? "opencode" : null;
  return null;
}

/** Detects unmanaged nested agent CLI invocations in a shell command string. */
export function detectNestedAgentCliCommand(command: string): string | null {
  for (const seg of splitShellSegments(command)) {
    const cli = matchAgentCli(stripWrappers(seg));
    if (cli) return cli;
  }
  return null;
}

/** Creates the pi `tool_call` hook blocking unmanaged nested agent CLI spawns unless disabled via PAPERWORK_BLOCK_NESTED_CLI_SPAWN=0. */
export function createNestedCliSpawnGuardHandler(env: Record<string, string | undefined> = process.env): PiToolCallHandler {
  const disabled = env.PAPERWORK_BLOCK_NESTED_CLI_SPAWN?.trim().toLowerCase();
  const enabled = disabled !== "0" && disabled !== "false";
  return (event) => {
    if (!enabled) return undefined;
    const toolName = typeof event?.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
    if (!SHELL_TOOL_NAMES.has(toolName)) return undefined;
    const command = event?.input && typeof event.input === "object" ? (event.input as { command?: unknown }).command : undefined;
    if (typeof command !== "string" || !command) return undefined;
    const cli = detectNestedAgentCliCommand(command);
    return cli ? { block: true, reason: `Blocked unmanaged nested CLI spawn (${cli}). Use harness_fanout (at depth 0) or complete the work inline instead of spawning raw agent subshells.` } : undefined;
  };
}
