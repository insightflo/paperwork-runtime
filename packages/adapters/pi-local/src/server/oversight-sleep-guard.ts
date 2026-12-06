import path from "node:path";
import type { PiToolCallHandler } from "./nested-cli-spawn-guard.js";

const SHELL_TOOLS = new Set(["bash", "powershell"]);
const OVERSIGHT_WAKE_REASONS = new Set(["mission_owner_periodic_review", "mission_oversight_failure", "mission_oversight_liveness_ghost"]);
const SLEEP_THRESHOLD_SECONDS = 10, MAX_SCAN_DEPTH = 32;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/, DURATION_RE = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/i;
const SHELL_CLIS = new Set(["sh", "bash", "zsh", "dash", "ash"]), PWSH_CLIS = new Set(["powershell", "pwsh"]);
const SHELL_ARG_FLAGS = new Set(["-o", "+o", "--rcfile", "--init-file"]);
const WRAPPER_ARG_FLAGS = new Set(["-u", "-C", "-S", "-n", "-k", "-s", "-o", "-e", "-i"]);
const LOOP_KEYWORDS = new Set(["while", "until", "for", "foreach"]), COMPOUND_PREFIXES = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{"]);
const REDIR_ONLY_RE = /^(?:\d*(?:>>|>\||<>|>&|<&|>|<)|&>>?)$/, REDIR_SELF_RE = /^(?:\d*(?:>&|<&)[\d-]+)$/;
const UNIT_SEC: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const CLI_NAME = (tok: string) => path.posix.basename(tok.replace(/\\/g, "/")).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
type HeredocSpec = { delimiter: string; quoted: boolean; stripTabs: boolean };

function parseHeredocDelimiter(input: string, start: number): { delimiter: string; quoted: boolean; nextIndex: number } {
  let i = start, delimiter = "", quoted = false;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  for (; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "'" || ch === '"') {
      quoted = true;
      for (i += 1; i < input.length && input[i] !== ch; i += 1) delimiter += ch === '"' && input[i] === "\\" && input[i + 1] !== undefined ? input[++i]! : input[i]!;
    } else if (ch === "\\" && input[i + 1] !== undefined) { quoted = true; delimiter += input[++i]!; }
    else if (/[\s;&|()<>]/.test(ch)) break;
    else delimiter += ch;
  }
  return { delimiter, quoted, nextIndex: i };
}

function scanBacktick(input: string, start: number, inDq: boolean, segments: string[][], depth: number): number {
  let inner = "", i = start;
  for (; i < input.length && input[i] !== "`"; i += 1) {
    inner += input[i] === "\\" && input[i + 1] !== undefined && ("`$\\" + (inDq ? '"' : "")).includes(input[i + 1]!) ? input[++i]! : input[i]!;
  }
  if (depth < MAX_SCAN_DEPTH) scanShellInto(inner, 0, false, segments, depth + 1);
  return i;
}

function consumeHeredocs(input: string, start: number, heredocs: HeredocSpec[], segments: string[][], depth: number): number {
  let pos = start;
  for (const hd of heredocs) {
    let body = "";
    while (pos < input.length) {
      const nl = input.indexOf("\n", pos), line = input.slice(pos, nl === -1 ? input.length : nl).replace(/\r$/, "");
      pos = nl === -1 ? input.length : nl + 1;
      if ((hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delimiter) break;
      if (!hd.quoted) body += `${line}\n`;
    }
    for (let i = 0; !hd.quoted && depth < MAX_SCAN_DEPTH && i < body.length; i += 1) {
      if (body[i] === "\\" && body[i + 1] !== undefined) i += 1;
      else if (body[i] === "$" && body[i + 1] === "(") i = scanShellInto(body, i + 2, true, segments, depth + 1);
      else if (body[i] === "`") i = scanBacktick(body, i + 1, false, segments, depth + 1);
    }
  }
  return pos;
}

function scanShellInto(cmd: string, start: number, stopOnParen: boolean, segments: string[][], depth = 0): number {
  let tokens: string[] = [], cur = "", inTok = false, quote: "'" | '"' | null = null;
  const heredocs: HeredocSpec[] = [];
  const pushTok = () => { if (inTok) { tokens.push(cur); cur = ""; inTok = false; } };
  const pushSeg = () => { pushTok(); if (tokens.length) { segments.push(tokens); tokens = []; } };
  for (let i = start; i < cmd.length; i += 1) {
    const ch = cmd[i]!, next = cmd[i + 1];
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (quote === '"') {
      if (ch === "\\" && next !== undefined) { cur += next; i += 1; }
      else if (ch === '"') quote = null;
      else if (ch === "$" && next === "(") i = depth < MAX_SCAN_DEPTH ? scanShellInto(cmd, i + 2, true, segments, depth + 1) : i + 1;
      else if (ch === "`") { if (depth < MAX_SCAN_DEPTH) i = scanBacktick(cmd, i + 1, true, segments, depth + 1); }
      else cur += ch;
      continue;
    }
    if (ch === "$" && next === "'") { inTok = true; for (i += 2; i < cmd.length && cmd[i] !== "'"; i += 1) cur += cmd[i] === "\\" && cmd[i + 1] !== undefined ? cmd[++i]! : cmd[i]!; }
    else if (ch === "\\" && next !== undefined) { cur += next; inTok = true; i += 1; }
    else if (ch === "'" || ch === '"') { quote = ch; inTok = true; }
    else if (ch === "<" && next === "<") {
      if (cmd[i + 2] === "<") { i += 2; continue; }
      const stripTabs = cmd[i + 2] === "-", hd = parseHeredocDelimiter(cmd, i + (stripTabs ? 3 : 2));
      if (hd.delimiter) { pushTok(); heredocs.push({ ...hd, stripTabs }); i = hd.nextIndex - 1; }
    } else if ((ch === "$" && next === "(") || ch === "(") { pushSeg(); i = depth < MAX_SCAN_DEPTH ? scanShellInto(cmd, i + (ch === "$" ? 2 : 1), true, segments, depth + 1) : i + (ch === "$" ? 1 : 0); }
    else if (ch === "`") { pushSeg(); if (depth < MAX_SCAN_DEPTH) i = scanBacktick(cmd, i + 1, false, segments, depth + 1); }
    else if (ch === ")") { pushSeg(); if (stopOnParen) return i; }
    else if (ch === "#" && !inTok) { while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i += 1; }
    else if (ch === "\n") { pushSeg(); if (heredocs.length) i = consumeHeredocs(cmd, i + 1, heredocs.splice(0), segments, depth) - 1; }
    else if (ch === "&" && next === ">") { pushTok(); const op = cmd[i + 2] === ">" ? "&>>" : "&>"; tokens.push(op); i += op.length - 1; }
    else if (ch === ">" || ch === "<") {
      const fd = inTok && /^\d+$/.test(cur) ? cur : "";
      if (fd) { cur = ""; inTok = false; } else pushTok();
      let op = ch;
      if ((ch === ">" && (next === ">" || next === "|" || next === "&")) || (ch === "<" && (next === "&" || next === ">"))) { op += next; i += 1; }
      if (op.endsWith("&")) { let dup = ""; while (i + 1 < cmd.length && /[\d-]/.test(cmd[i + 1]!)) dup += cmd[++i]!; tokens.push(`${fd}${op}${dup}`); }
      else tokens.push(`${fd}${op}`);
    }
    else if (";\r&|".includes(ch)) { pushSeg(); if ((ch === "&" || ch === "|") && next === ch) i += 1; }
    else if (/\s/.test(ch)) pushTok();
    else { cur += ch; inTok = true; }
  }
  pushSeg();
  return cmd.length;
}

function stripRedirections(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (REDIR_SELF_RE.test(tok)) continue;
    if (REDIR_ONLY_RE.test(tok)) { if (i + 1 < tokens.length) i += 1; continue; }
    out.push(tok);
  }
  return out;
}

function stripWrappers(rawTokens: string[]): string[] {
  const tokens = stripRedirections(rawTokens);
  let i = 0;
  while (i < tokens.length && COMPOUND_PREFIXES.has(tokens[i]!)) i += 1;
  while (i < tokens.length) {
    const tok = tokens[i]!, base = CLI_NAME(tok);
    if (ENV_ASSIGN_RE.test(tok) || base === "nohup" || base === "command" || base === "exec" || base === "time") { i += 1; continue; }
    if (base === "env" || base === "nice" || base === "stdbuf" || base === "caffeinate" || base === "timeout") {
      i += 1;
      while (i < tokens.length && tokens[i]!.startsWith("-")) { if (WRAPPER_ARG_FLAGS.has(tokens[i++]!) && i < tokens.length) i += 1; }
      if (base === "timeout" && i < tokens.length && DURATION_RE.test(tokens[i]!)) i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function extractSubcommand(cli: string, args: string[]): string | null {
  if (PWSH_CLIS.has(cli)) {
    const idx = args.findIndex((a) => a.toLowerCase() === "-c" || a.toLowerCase() === "-command");
    return idx >= 0 ? args.slice(idx + 1).join(" ") || null : null;
  }
  if (cli === "eval") return (args[0] === "--" ? args.slice(1) : args).join(" ") || null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--" || (!a.startsWith("-") && !a.startsWith("+"))) return null;
    if (SHELL_ARG_FLAGS.has(a)) i += 1;
    else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return (args[i + 1] === "--" ? args[i + 2] : args[i + 1]) ?? null;
  }
  return null;
}

function parseSleepSeconds(cli: string, args: string[]): number | null {
  if (cli === "start-sleep") {
    let scale = 1, raw: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const l = args[i]!.toLowerCase();
      if (l === "-milliseconds" || l === "-ms") { scale = 0.001; raw = args[++i] ?? raw; }
      else if (l === "-seconds" || l === "-s") { scale = 1; raw = args[++i] ?? raw; }
      else if (!l.startsWith("-")) raw = args[i]!;
    }
    return raw && Number.isFinite(Number(raw)) ? Number(raw) * scale : null;
  }
  let total = 0, seen = false, endOpts = false;
  for (const arg of args) {
    if (!endOpts && arg === "--") { endOpts = true; continue; }
    if (!endOpts && arg.startsWith("-")) return null;
    if (/^inf(?:inity)?$/i.test(arg)) return Number.POSITIVE_INFINITY;
    const m = DURATION_RE.exec(arg), unit = m ? UNIT_SEC[m[2]!.toLowerCase()] : undefined;
    if (!m || unit === undefined) return null;
    total += Number(m[1]) * unit; seen = true;
  }
  return seen ? total : null;
}

/** Detects >=10s foreground sleep or any-duration sleep inside a shell loop. */
export function detectOversightSleepCommand(command: string, depth = 0, inLoop = false): string | null {
  if (depth > 12) return null;
  const segments: string[][] = [];
  scanShellInto(command, 0, false, segments);
  const closers: Array<"done" | "}"> = [];
  let pendingBrace = false, braceNest = 0;
  for (const seg of segments) {
    const head = seg[0]?.toLowerCase();
    if (head && LOOP_KEYWORDS.has(head)) { closers.push("done"); pendingBrace = true; }
    else if (head === "do") pendingBrace = false;
    else if (pendingBrace && (head === "{" || seg.includes("{"))) { closers[closers.length - 1] = "}"; pendingBrace = false; braceNest = 0; }
    else if (closers[closers.length - 1] === "}" && (head === "{" || seg.includes("{"))) braceNest += 1;
    const activeLoop = inLoop || closers.length > 0;
    const stripped = stripWrappers(seg[seg.length - 1] === "}" && seg.length > 1 ? seg.slice(0, -1) : seg);
    if (stripped.length > 0) {
      const cli = CLI_NAME(stripped[0]!), args = stripped.slice(1);
      if (SHELL_CLIS.has(cli) || PWSH_CLIS.has(cli) || cli === "eval") {
        const sub = extractSubcommand(cli, args);
        if (sub) { const hit = detectOversightSleepCommand(sub, depth + 1, activeLoop); if (hit) return hit; }
      } else if (cli === "sleep" || cli === "start-sleep") {
        if (activeLoop) return `loop ${cli} (${args.join(" ") || "0"})`;
        const secs = parseSleepSeconds(cli, args);
        if (secs !== null && secs >= SLEEP_THRESHOLD_SECONDS) return `${cli} ${args.join(" ")}`.trim();
      }
    }
    if (head === "done") { const idx = closers.lastIndexOf("done"); if (idx >= 0) closers.splice(idx, 1); pendingBrace = false; }
    else if (seg[seg.length - 1] === "}" && closers[closers.length - 1] === "}") { if (braceNest > 0) braceNest -= 1; else closers.pop(); }
  }
  return null;
}

export function isOversightSleepGuardEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const override = env.PAPERWORK_BLOCK_OVERSIGHT_SLEEP?.trim().toLowerCase();
  if (override === "0" || override === "false") return false;
  if (env.PAPERCLIP_ISSUE_ORIGIN_KIND?.trim() === "mission_main_executor_oversight") return true;
  return OVERSIGHT_WAKE_REASONS.has(env.PAPERCLIP_WAKE_REASON?.trim() ?? "");
}

/** Creates the pi `tool_call` hook blocking foreground sleep polling on oversight runs. */
export function createOversightSleepGuardHandler(env: Record<string, string | undefined> = process.env): PiToolCallHandler {
  const enabled = isOversightSleepGuardEnabled(env);
  return (event) => {
    const toolName = enabled && typeof event?.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
    const command = SHELL_TOOLS.has(toolName) && event?.input && typeof event.input === "object"
      ? (event.input as { command?: unknown }).command : undefined;
    const hit = typeof command === "string" && command ? detectOversightSleepCommand(command) : null;
    return hit ? { block: true, reason: `Blocked foreground ${hit} in oversight run. Each oversight run is a single-shot check-in, not a monitoring daemon: post a brief status update (or no_action_waiting decision) and exit immediately; runtime supervision wakes this oversight issue on completion, failure, or stall.` } : undefined;
  };
}
