import path from "node:path";

export type PiToolCallEvent = { toolName?: unknown; input?: { command?: unknown } | unknown };
export type PiToolCallBlockResult = { block: true; reason: string };
export type PiToolCallHandler = (event: PiToolCallEvent) => Promise<PiToolCallBlockResult | undefined> | PiToolCallBlockResult | undefined;

const ENV_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const SHELL_TOOL_NAMES = new Set(["bash", "powershell"]);
const SHELL_WRAPPER_CLIS = new Set(["sh", "bash", "zsh", "dash", "ash"]);
const SHELL_ARG_FLAGS = new Set(["-o", "+o", "--rcfile", "--init-file"]);
const SHELL_C_FLAG_RE = /^-[A-Za-z]*c[A-Za-z]*$/;
const MAX_SCAN_DEPTH = 32;
const WRAPPER_ARG_FLAGS = new Set(["-u", "-C", "-S", "-n", "-k", "-s", "-o", "-e", "-i"]);
const NPX_VAL_FLAGS = new Set(["-p", "--package", "--shell", "--userconfig"]);
const CODEX_VAL_FLAGS = new Set(["-m", "--model", "-c", "--config", "-s", "--sandbox", "-a", "--ask-for-approval", "-C", "--cd", "--profile"]);
const METADATA_FLAGS = new Set(["-v", "--version", "-h", "--help"]);
const AGENT_PROMPT_FLAGS = new Set(["-p", "--print", "--no-session", "--yolo", "--dangerously-skip-permissions", "--output-format"]);
const NPM_PACKAGE_ALIASES: Record<string, string> = {
  "@earendil-works/pi-coding-agent": "pi",
  "@anthropic-ai/claude-code": "claude",
  "@openai/codex": "codex",
  "opencode-ai": "opencode",
};
const CLI_NAME = (tok: string) => path.posix.basename(tok.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
const resolveCliName = (tok: string) => {
  const pkg = tok.replace(/^(@[^/]+\/[^@]+|[^@/][^@]*)@.+$/, "$1").toLowerCase();
  return NPM_PACKAGE_ALIASES[pkg] ?? CLI_NAME(tok);
};

interface HeredocSpec {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

function parseHeredocDelimiter(input: string, start: number): { delimiter: string; quoted: boolean; nextIndex: number } {
  let i = start, delimiter = "", quoted = false;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "'") {
      quoted = true; i += 1;
      while (i < input.length && input[i] !== "'") { delimiter += input[i]!; i += 1; }
      if (input[i] === "'") i += 1;
    } else if (ch === '"') {
      quoted = true; i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && input[i + 1] !== undefined) { delimiter += input[i + 1]!; i += 2; continue; }
        delimiter += input[i]!; i += 1;
      }
      if (input[i] === '"') i += 1;
    } else if (ch === "\\" && input[i + 1] !== undefined) {
      quoted = true; delimiter += input[i + 1]!; i += 2;
    } else if (/[\s;&|()<>]/.test(ch)) {
      break;
    } else {
      delimiter += ch; i += 1;
    }
  }
  return { delimiter, quoted, nextIndex: i };
}

function scanBacktickInto(input: string, start: number, inDoubleQuote: boolean, segments: string[][], scanDepth: number): number {
  let inner = "", i = start;
  while (i < input.length) {
    const ch = input[i]!, next = input[i + 1];
    if (ch === "`") break;
    if (ch === "\\" && next !== undefined && (next === "`" || next === "$" || next === "\\" || (inDoubleQuote && next === '"'))) {
      inner += next; i += 2; continue;
    }
    inner += ch; i += 1;
  }
  if (scanDepth < MAX_SCAN_DEPTH) scanShellInto(inner, 0, false, segments, scanDepth + 1);
  return i;
}

function consumeHeredocs(input: string, start: number, heredocs: HeredocSpec[], segments: string[][], scanDepth: number): number {
  let pos = start;
  for (const hd of heredocs) {
    let body = "";
    while (pos < input.length) {
      const nl = input.indexOf("\n", pos), lineEnd = nl === -1 ? input.length : nl;
      const raw = input.slice(pos, lineEnd), line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      pos = nl === -1 ? input.length : nl + 1;
      if ((hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delimiter) break;
      if (!hd.quoted) body += `${line}\n`;
    }
    if (!hd.quoted && body.length > 0 && scanDepth < MAX_SCAN_DEPTH) {
      for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!, next = body[i + 1];
        if (ch === "\\" && next !== undefined) { i += 1; continue; }
        if (ch === "$" && next === "(") i = scanShellInto(body, i + 2, true, segments, scanDepth + 1);
        else if (ch === "`") i = scanBacktickInto(body, i + 1, false, segments, scanDepth + 1);
      }
    }
  }
  return pos;
}

function scanShellInto(command: string, start: number, stopOnParen: boolean, segments: string[][], scanDepth = 0): number {
  let tokens: string[] = [], cur = "", inToken = false, quote: "'" | '"' | null = null;
  const pendingHeredocs: HeredocSpec[] = [];
  const pushSeg = () => {
    if (inToken) { tokens.push(cur); cur = ""; inToken = false; }
    if (tokens.length > 0) { segments.push(tokens); tokens = []; }
  };
  for (let i = start; i < command.length; i += 1) {
    const ch = command[i]!, next = command[i + 1];
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (quote === '"') {
      if (ch === "\\" && next !== undefined) { cur += next; i += 1; continue; }
      if (ch === '"') { quote = null; continue; }
      if (ch === "$" && next === "(") {
        if (scanDepth < MAX_SCAN_DEPTH) i = scanShellInto(command, i + 2, true, segments, scanDepth + 1);
        else i += 1;
        continue;
      }
      if (ch === "`") {
        if (scanDepth < MAX_SCAN_DEPTH) i = scanBacktickInto(command, i + 1, true, segments, scanDepth + 1);
        continue;
      }
      cur += ch; continue;
    }
    if (ch === "$" && next === "'") {
      inToken = true; i += 2;
      while (i < command.length && command[i] !== "'") {
        if (command[i] === "\\" && command[i + 1] !== undefined) { cur += command[i + 1]!; i += 2; }
        else { cur += command[i]!; i += 1; }
      }
      continue;
    }
    if (ch === "\\" && next !== undefined) { cur += next; inToken = true; i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (ch === "<" && next === "<") {
      if (command[i + 2] === "<") { i += 2; continue; }
      const stripTabs = command[i + 2] === "-";
      const hd = parseHeredocDelimiter(command, i + (stripTabs ? 3 : 2));
      if (hd.delimiter.length > 0) {
        if (inToken) { tokens.push(cur); cur = ""; inToken = false; }
        pendingHeredocs.push({ delimiter: hd.delimiter, quoted: hd.quoted, stripTabs });
        i = hd.nextIndex - 1; continue;
      }
    }
    if (ch === "$" && next === "(") {
      pushSeg();
      if (scanDepth < MAX_SCAN_DEPTH) i = scanShellInto(command, i + 2, true, segments, scanDepth + 1);
      else i += 1;
      continue;
    }
    if (ch === "`") {
      pushSeg();
      if (scanDepth < MAX_SCAN_DEPTH) i = scanBacktickInto(command, i + 1, false, segments, scanDepth + 1);
      continue;
    }
    if (ch === "(") {
      pushSeg();
      if (scanDepth < MAX_SCAN_DEPTH) i = scanShellInto(command, i + 1, true, segments, scanDepth + 1);
      continue;
    }
    if (ch === ")") { pushSeg(); if (stopOnParen) return i; continue; }
    if (ch === "#" && !inToken) { while (i + 1 < command.length && command[i + 1] !== "\n") i += 1; continue; }
    if (ch === "\n") {
      pushSeg();
      if (pendingHeredocs.length > 0) i = consumeHeredocs(command, i + 1, pendingHeredocs.splice(0), segments, scanDepth) - 1;
      continue;
    }
    if (";\r&|".includes(ch)) { pushSeg(); if ((ch === "&" || ch === "|") && next === ch) i += 1; continue; }
    if (/\s/.test(ch)) { if (inToken) { tokens.push(cur); cur = ""; inToken = false; } continue; }
    cur += ch; inToken = true;
  }
  pushSeg();
  return command.length;
}

function splitShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  scanShellInto(command, 0, false, segments);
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
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!; i += 1;
        if (flag === "--") break;
        if (NPX_VAL_FLAGS.has(flag) && !flag.includes("=") && i < tokens.length) i += 1;
      }
      continue;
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

function extractShellCommandArg(args: string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") return null;
    if (SHELL_ARG_FLAGS.has(a)) { i += 1; continue; }
    if (SHELL_C_FLAG_RE.test(a)) {
      const cmd = args[i + 1] === "--" ? args[i + 2] : args[i + 1];
      return cmd ?? null;
    }
    if (!a.startsWith("-") && !a.startsWith("+")) return null;
  }
  return null;
}

function matchAgentCli(tokens: string[], depth: number): string | null {
  if (tokens.length === 0) return null;
  const cli = resolveCliName(tokens[0]!), args = tokens.slice(1);
  if (SHELL_WRAPPER_CLIS.has(cli)) {
    const subCmd = extractShellCommandArg(args);
    if (subCmd) return detectNestedAgentCliCommand(subCmd, depth + 1);
  }
  if (cli === "eval") {
    const evalArgs = args[0] === "--" ? args.slice(1) : args;
    return evalArgs.length > 0 ? detectNestedAgentCliCommand(evalArgs.join(" "), depth + 1) : null;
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
export function detectNestedAgentCliCommand(command: string, depth = 0): string | null {
  if (depth > 12) return null;
  for (const seg of splitShellSegments(command)) {
    const cli = matchAgentCli(stripWrappers(seg), depth);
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
