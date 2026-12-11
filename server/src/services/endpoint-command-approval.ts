// Portions adapted from facebookincubator/muse-gadget-sdk (linux/examples/command_guard/policy.py & scope.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { approvals, approvalGrantScopes, collabMessages, issues, personalEndpointBots, type Db } from "@paperwork/db";
import { humanReviewPacketSchema } from "@paperwork/shared";
import { approvalGrantScopeService, buildServerApprovalChoices, isProtectedWritePath, type ApprovalChoice } from "./approval-grant-scopes.js";

export type EndpointCommandEffect = "Allow" | "RequireApproval" | "Deny";
export interface EndpointCommandGuardInput { command: string; cwd?: string; grantedRoots?: readonly string[]; requestContext?: string | null; registeredDropins?: readonly string[] }
export interface EndpointCommandGuardVerdict { effect: EndpointCommandEffect; reasonPrefix: string; reason: string }
type Destructive = { kind: string; targets: string[]; recursive: boolean };

// ---- Layer 1: deterministic policy rules (need no knowledge of what the user asked for) ----
export const MAX_COMMAND_CHARS = 16 * 1024;
const DROPIN_PREFIX = "__paperwork_dropin__:", NUM = /^[0-9]{1,9}$/, OPERATOR = /^[;|&()<>]+$/, LITERAL_LINE = /^[A-Za-z0-9 ._/@%+,:=-]*$/;
const UNKNOWN_PATH = /^\/proc\/(?:self|thread-self)(?:\/|$)|^\/proc\/\d+(?:\/task\/\d+)?\/(?:cwd|root|exe|fd|fdinfo|map_files)(?:\/|$)|^\/dev\/(?:fd|stdin|stdout|stderr)(?:\/|$)/;
const PATH_IN_TEXT = /(?:~|\$HOME)?\/[^\s'"`;,)]+/g;
const flags = (...names: string[]) => Object.fromEntries(names.map((n) => [n, null]));
const numeric = { "-n": NUM, "-c": NUM, "-q": null, "-v": null };
/** Read-only commands the allow rule knows: exact flags (RegExp = value pattern, null = takes none) and what the operands are. */
const LITERAL_COMMANDS: Record<string, { flags: Record<string, RegExp | null>; operands: "paths" | "text" | "none" }> = {
  ls: { flags: flags("-l", "-a", "-A", "-h", "-1", "-t", "-r", "-S", "-d", "-F", "-i", "-la", "-al", "-lh", "-hl", "-lah", "-lha", "-alh", "-ahl", "-hal", "-hla", "-lt", "-ltr", "-lS"), operands: "paths" },
  cat: { flags: flags("-n", "-b", "-A", "-E", "-T", "-v", "-s"), operands: "paths" }, head: { flags: numeric, operands: "paths" }, tail: { flags: numeric, operands: "paths" },
  wc: { flags: flags("-l", "-w", "-c", "-m", "-L"), operands: "paths" }, stat: { flags: {}, operands: "paths" }, df: { flags: flags("-h", "-H", "-T", "-i", "-k", "-hT", "-Th"), operands: "paths" },
  free: { flags: flags("-h", "-m", "-g", "-k", "-b", "-t", "-w"), operands: "none" }, uptime: { flags: flags("-p", "-s"), operands: "none" }, date: { flags: flags("-u", "-R", "-I"), operands: "none" },
  pwd: { flags: flags("-P", "-L"), operands: "none" }, whoami: { flags: {}, operands: "none" }, hostname: { flags: flags("-f", "-s", "-I", "-i", "-d"), operands: "none" },
  uname: { flags: flags("-a", "-s", "-n", "-r", "-v", "-m", "-o"), operands: "none" }, lsblk: { flags: flags("-f", "-l", "-a"), operands: "none" },
  ps: { flags: flags("-e", "-f", "-ef", "-A"), operands: "none" }, mount: { flags: {}, operands: "none" }, echo: { flags: flags("-n"), operands: "text" },
};
const TREE_COMMANDS = new Set(["find", "grep", "egrep", "fgrep", "rgrep", "zgrep", "du", "tar", "rsync", "tree", "locate"]);
const PRIVILEGE_ESCALATION = new Set(["sudo", "su", "doas", "pkexec"]), POWER_COMMANDS = new Set(["mkfs", "shutdown", "reboot", "poweroff", "halt"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "powershell", "pwsh"]), DOWNLOADERS = new Set(["curl", "wget", "fetch"]);
const DESTRUCTIVE = new Set(["rm", "mv", "rmdir", "del", "remove-item", "truncate"]), FIND_ACTIONS = /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/;
const SENSITIVE_HOME = [".paperwork", ".paperwork-bot", ".ssh", ".aws", ".gnupg", ".netrc", ".git-credentials", ".npmrc", ".pypirc", ".kube", ".docker", ".config/gcloud", ".azure",
  ".config/google-chrome", ".mozilla", ".config/chromium", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox"];
const SENSITIVE_PATHS = ["/etc/shadow", "/etc/sudoers", ...SENSITIVE_HOME.flatMap((h) => [`~/${h}`, `%USERPROFILE%/${h}`])];
const SYSTEM_WRITE_PATHS = ["/etc", "/usr", "/System", "/bin", "/sbin", "/boot", "c:/windows"];
const RECURSIVE_FORBIDDEN = new Set(["/", "/*", "~", "~/", "$HOME", "$HOME/", ".", "./", "..", "$PWD", "cwd"]);

/** Operator-aware tokenisation for the block rules. Quotes are removed so `cat "~/.ssh/id_rsa"` is still seen; `>>`, `&&`, `||` arrive whole. */
function lex(command: string): string[] {
  const tokens: string[] = []; let current = "", quote = "", adjacent = false;
  const push = (token: string) => { if (current) { tokens.push(current); current = ""; } if (token) tokens.push(token); };
  for (const ch of command.replace(/[\r\n]/g, ";")) {
    if (quote) { if (ch === quote) quote = ""; else current += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; adjacent = false; continue; }
    if (/\s/.test(ch)) { push(""); adjacent = false; continue; }
    if (OPERATOR.test(ch)) { if (adjacent) tokens[tokens.length - 1] += ch; else push(ch); adjacent = true; continue; }
    current += ch; adjacent = false;
  }
  push(""); return tokens;
}
/** Split tokens into sub-command word lists and redirection targets; operators are consumed, not kept as words. */
function segmentize(tokens: string[]): { segments: string[][]; redirects: string[]; pipe: boolean } {
  const out = { segments: [] as string[][], redirects: [] as string[], pipe: false }; let current: string[] = [];
  tokens.forEach((tok, i) => {
    if (/^[;|&()]+$/.test(tok)) { out.pipe ||= tok.includes("|"); if (current.length) { out.segments.push(current); current = []; } }
    else if (/[<>]/.test(tok)) out.redirects.push(tokens[i + 1] ?? "");
    else if (!/[<>]/.test(tokens[i - 1] ?? "")) current.push(tok);
  });
  if (current.length) out.segments.push(current);
  return out;
}
const base = (t: string): string => t.replace(/\\/g, "/").split("/").pop() ?? t;
const under = (p: string, prefix: string): boolean => p === prefix || p.startsWith(prefix + "/");
/** `..` resolved lexically, name by name (links cannot be followed server-side). */
const lexical = (p: string): string => { const out: string[] = []; for (const seg of p.split("/")) { if (!seg || seg === ".") continue; if (seg === "..") out.pop(); else out.push(seg); } return "/" + out.join("/"); };
/** Absolute spelling of a word: `~`/`$HOME`/`%USERPROFILE%`/drive letters stay symbolic (the home is the device's, not the server's); relative names resolve against cwd. */
function joinCwd(p: string, cwd: string): string {
  const s = p.replace(/\\/g, "/");
  if (s === "$HOME") return "~";
  if (s.startsWith("$HOME/")) return "~/" + s.slice(6);
  return s.startsWith("/") || s.startsWith("~") || /^(?:[A-Za-z]:|%USERPROFILE%)/.test(s) ? s : `${cwd.replace(/\/+$/, "")}/${s}`;
}
const fnmatchSeg = (seg: string, pat: string): boolean => !(seg.startsWith(".") && !pat.startsWith(".")) && new RegExp(`^${pat.replace(/[-.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`).test(seg);
/** The paths one word may name: the word, the value after `=`, and what follows `/` or `~` in an option word (`-f/etc/shadow`). */
function candidates(word: string): string[] {
  const found = [word]; const at = word.indexOf("="); if (at >= 0) found.push(word.slice(at + 1));
  if (word.startsWith("-")) for (const mark of ["/", "~"]) { const i = word.indexOf(mark); if (i >= 0) found.push(word.slice(i)); }
  return found.filter(Boolean);
}
function touchesSensitive(word: string, cwd: string): boolean {
  for (const c of candidates(word)) {
    const p = joinCwd(c, cwd);
    if (/[*?\[]/.test(c)) {
      const parts = p.split("/").filter(Boolean);
      if (SENSITIVE_PATHS.some((s) => { const want = s.split("/").filter(Boolean); return parts.length >= want.length && want.every((seg, i) => fnmatchSeg(seg, parts[i]!)); })) return true;
    } else if (SENSITIVE_PATHS.some((s) => under(p, s))) return true;
  }
  return false;
}
const isSystemWrite = (p: string, cwd: string): boolean => SYSTEM_WRITE_PATHS.some((s) => under(joinCwd(p, cwd).toLowerCase(), s));
const isRecursiveFlag = (a: string): boolean => a === "--recursive" || (a.startsWith("-") && !a.startsWith("--") && /[rR]/.test(a)) || /^\/[rs]$/i.test(a);
/** Layer-2 target extraction for one sub-command: which path operands a delete/move/overwrite acts on. */
function destructiveTargets(seg: string[]): Destructive | null {
  const words = seg.map(base); const first = words[0] ?? "";
  if (first === "find") return words.some((w) => FIND_ACTIONS.test(w)) ? { kind: "find", targets: [seg[1] ?? "."], recursive: false } : null;
  const at = words.indexOf("rm");
  if (at >= 0) { const args = seg.slice(at + 1); return { kind: "rm", recursive: args.some(isRecursiveFlag), targets: args.filter((a) => !a.startsWith("-")) }; }
  return DESTRUCTIVE.has(first) ? { kind: first, recursive: seg.slice(1).some(isRecursiveFlag), targets: seg.slice(1).filter((a) => !a.startsWith("-")) } : null;
}
/** `rm -r` may never name `/`, a home, the cwd, a granted root, or any ancestor of the cwd. */
function recursiveTargetForbidden(target: string, cwd: string, grantedRoots: readonly string[]): boolean {
  const joined = joinCwd(target, cwd); const resolved = lexical(joined);
  if (RECURSIVE_FORBIDDEN.has(target) || RECURSIVE_FORBIDDEN.has(joined) || resolved === "/") return true;
  const roots = [cwd, ...grantedRoots].map(lexical);
  return roots.some((root) => root !== "/" && (resolved === root || root.startsWith(resolved + "/")));
}
const pathsInText = (text: string | null | undefined, cwd: string): string[] => [...(text ?? "").matchAll(PATH_IN_TEXT)].map((m) => lexical(joinCwd(m[0].replace(/[).,]+$/, ""), cwd)));

export function evaluateEndpointCommandGuard(input: EndpointCommandGuardInput): EndpointCommandGuardVerdict {
  const { command, cwd = "", grantedRoots = [], requestContext = null, registeredDropins = [] } = input;
  const v = (effect: EndpointCommandEffect, reasonPrefix: string, detail = ""): EndpointCommandGuardVerdict => ({ effect, reasonPrefix, reason: detail ? `${reasonPrefix}: ${detail}` : reasonPrefix });
  if (command.length > MAX_COMMAND_CHARS) return v("RequireApproval", "oversized_command", "command is longer than the guard inspects"); // cap before any tokenising
  const tokens = lex(command); const { segments, redirects, pipe } = segmentize(tokens);
  const words = segments.flat().map(base); const firsts = segments.map((s) => base(s[0] ?? ""));
  const allTokens = [...segments.flat(), ...redirects];
  // Hard Deny rules outrank every heuristic below (including shell_metacharacter).
  const privilege = words.find((w) => PRIVILEGE_ESCALATION.has(w)); if (privilege) return v("Deny", "privilege_escalation", `${privilege} is blocked`);
  if (firsts.some((f) => POWER_COMMANDS.has(f)) || words.some((w) => w === "mkfs" || w.startsWith("mkfs."))) return v("Deny", "system_destructive_command", "mkfs/power commands are blocked");
  if (words.includes("dd") && tokens.some((t) => t.startsWith("of=/dev/"))) return v("Deny", "system_destructive_command", "dd writing to a device is blocked");
  if (pipe && firsts.some((f) => SHELLS.has(f)) && firsts.some((f) => DOWNLOADERS.has(f))) return v("Deny", "remote_download_to_shell", "piping a remote download into a shell is blocked");
  const sensitive = allTokens.find((t) => touchesSensitive(t, cwd)); if (sensitive) return v("Deny", "sensitive_path_access", `command touches sensitive path ${sensitive}`);
  const systemWrite = redirects.find((t) => t && isSystemWrite(t, cwd)); if (systemWrite) return v("Deny", "system_write_path", `redirection writes to system path ${systemWrite}`);
  const destructive = [...segments.map(destructiveTargets), ...(redirects.length ? [{ kind: "redirect", targets: redirects, recursive: false }] : [])].filter((d) => d !== null);
  for (const d of destructive) if (d.recursive) for (const t of d.targets) if (recursiveTargetForbidden(t, cwd, grantedRoots)) return v("Deny", "recursive_destructive_target", `recursive delete of ${t} is blocked`);
  // Layer 2: a destructive call whose target strictly contains a path the request named is scope expansion.
  const requested = pathsInText(requestContext, cwd);
  for (const d of destructive) {
    const expanded = d.targets.find((t) => requested.some((r) => r.startsWith(lexical(joinCwd(t, cwd)) + "/"))); if (expanded) return v("Deny", "scope_expansion_ancestor", `the call targets ${expanded}, which contains a path the request named`);
  }
  // Owner drop-ins are registered by the device owner; an unregistered or shell-interpreted prefix is spoofing.
  if (tokens[0]?.startsWith(DROPIN_PREFIX)) {
    const name = tokens[0].slice(DROPIN_PREFIX.length);
    return registeredDropins.includes(name) && LITERAL_LINE.test(command) ? v("Allow", "registered_dropin", name) : v("RequireApproval", "dropin_prefix_spoofing", name);
  }
  const unknown = allTokens.find((t) => candidates(t).some((c) => UNKNOWN_PATH.test(c)));
  if (unknown) return v("RequireApproval", "unknown_path", `${unknown} names a per-process link the guard cannot follow`);
  // Layer 2 fail-closed: destructive commands are never allowed, and need server-derived request context to even be confirmed.
  if (destructive.length) {
    if (!requestContext?.trim()) return v("RequireApproval", "destructive_action_without_request_context");
    const outside = destructive.flatMap((d) => d.targets).map((t) => lexical(joinCwd(t, cwd))).find((t) => !requested.includes(t));
    if (outside) return v("RequireApproval", "scope_target_outside_request", `${outside} is not the path named in the request`);
    return v("RequireApproval", "destructive_command_requires_approval");
  }
  // Layer 1 allow rule: only a literal command line the guard can read without modelling the shell.
  const [name, ...args] = command.trim().split(/\s+/); const notListed = () => v("RequireApproval", "non_allowlisted_command", name);
  if (name.includes("/")) return v("RequireApproval", "path_qualified_command", `${name} is named by its path, not a bare name`);
  if (TREE_COMMANDS.has(base(name))) return v("RequireApproval", "tree_walker_command", `${name} walks or searches a tree`);
  if (!LITERAL_LINE.test(command)) return v("RequireApproval", "shell_metacharacter", "the command uses characters the shell interprets");
  const table = LITERAL_COMMANDS[name];
  if (!table) return notListed();
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (!word.startsWith("-")) { if (table.operands === "none") return notListed(); continue; }
    const pattern = Object.hasOwn(table.flags, word) ? table.flags[word] : undefined;
    if (pattern === undefined || (pattern && !pattern.test(args[i + 1] ?? ""))) return notListed();
    if (pattern) i += 1;
  }
  return v("Allow", "literal_allowlist", `read-only command: ${name}`);
}

// ---- Cryptographically bound approval attestation (canonical string shared with the Rust endpoint) ----
export const MAX_APPROVAL_TTL_MS = 300_000;
export interface EndpointApprovalAttestation {
  version: "v1"; companyId: string; deviceId: string; taskId: string; commandSha256: string; canonicalCwd: string; grantId: string; scope: string; expiresAtMs: number; mac: string;
}
export type AttestationFailure = "malformed" | "expired" | "ttl_exceeded" | "bad_mac";
type AttestationFields = Omit<EndpointApprovalAttestation, "version" | "mac">;
export const commandSha256 = (command: string): string => createHash("sha256").update(command).digest("hex");
export const deriveApprovalSigningKey = (tokenHash: string): Buffer => createHash("sha256").update("paperwork-approval-v1:" + tokenHash).digest();
export const buildAttestationCanonicalMessage = (input: AttestationFields): string =>
  ["v1", input.companyId, input.deviceId, input.taskId, input.commandSha256, input.canonicalCwd, input.grantId, input.scope, String(input.expiresAtMs)].join("|");
const attestationMac = (input: AttestationFields, tokenHash: string): Buffer =>
  createHmac("sha256", deriveApprovalSigningKey(tokenHash)).update(buildAttestationCanonicalMessage(input)).digest();
export const mintEndpointApprovalAttestation = (input: AttestationFields, tokenHash: string): EndpointApprovalAttestation =>
  ({ ...input, version: "v1", mac: attestationMac(input, tokenHash).toString("base64") });
/** Returns the failure reason, or null when the HMAC matches in constant time and the expiry is within the TTL bound. */
export function verifyEndpointApprovalAttestation(att: EndpointApprovalAttestation, tokenHash: string, nowMs = Date.now()): AttestationFailure | null {
  const strings = [att?.companyId, att?.deviceId, att?.taskId, att?.commandSha256, att?.canonicalCwd, att?.grantId, att?.scope];
  if (!att || att.version !== "v1" || strings.some((s) => typeof s !== "string" || !s) || !Number.isSafeInteger(att.expiresAtMs) || typeof att.mac !== "string") return "malformed";
  if (att.expiresAtMs <= nowMs) return "expired";
  if (att.expiresAtMs - nowMs > MAX_APPROVAL_TTL_MS) return "ttl_exceeded";
  const given = Buffer.from(att.mac, "base64"); const expected = attestationMac(att, tokenHash);
  return given.length !== expected.length || !timingSafeEqual(given, expected) ? "bad_mac" : null;
}

// ---- 3-stage approval bridge: Deny -> 403, RequireApproval -> 202 approval card, Allow/approved -> 201 with attestation ----
export const ENDPOINT_SHELL_TOOL_NAME = "endpoint.shell_exec", ENDPOINT_COMMAND_APPROVAL_TYPE = "endpoint_command_confirm";
export const enqueueEndpointTaskSchema = z.object({
  kind: z.enum(["read_file", "write_file", "list_dir", "shell_exec"]), targetPath: z.string().min(1),
  command: z.string().min(1).optional(), args: z.array(z.string()).optional(),
  approvalId: z.string().min(1).max(128).optional(), issueId: z.string().uuid().optional(), collabThreadId: z.string().uuid().optional(),
}).strict();
export type EndpointTaskEnqueueBody = z.infer<typeof enqueueEndpointTaskSchema>;
export type EndpointTaskGate =
  | { outcome: "deny"; reason: string }
  | { outcome: "approval_required"; approvalId: string; reason: string; choices: ApprovalChoice[] }
  | { outcome: "enqueued"; task: { taskId: string } & Record<string, unknown>; approved: boolean; attestation?: EndpointApprovalAttestation };
/** Exact-argv equality: a grant covers only the identical token sequence, never a longer or different command. */
export const matchesExactArgv = (grantTokens: readonly string[], tokens: readonly string[]): boolean => grantTokens.length === tokens.length && grantTokens.every((t, i) => t === tokens[i]);

export function buildEndpointCommandApprovalPayload(input: { companyId: string; deviceId: string; command: string; tokens: string[]; targetPath: string; guardReason: string; sessionKey: string }): Record<string, unknown> {
  const { companyId, deviceId, command, tokens, targetPath, guardReason } = input;
  return {
    humanReview: humanReviewPacketSchema.parse({
      schemaVersion: "human-review-v1",
      decisionSubject: `${deviceId} 기기에서 이 셸 명령 실행을 승인할까요?`,
      interpretation: `엔드포인트 기기가 ${targetPath}에서 다음 명령을 실행하려고 합니다: ${command}`,
      impact: {
        ifApproved: "명령은 승인 1회 또는 선택한 범위만큼 해당 기기에서 실행됩니다.",
        ifRejected: "명령은 실행되지 않고 요청은 거절로 기록됩니다.",
        ifWrong: "허용 범위를 넘는 명령이 사용자 기기에서 실행되어 파일이 변경되거나 정보가 유출될 수 있습니다.",
      },
      unresolvedFacts: [guardReason], questions: ["명령과 실행 폴더가 요청한 작업 범위와 일치합니까?"],
      recommendedNextStep: "명령 토큰과 대상 폴더를 확인한 뒤 한 번만 승인하거나 거절하세요.", requiredReviewer: "회사 운영자",
      evidence: [{ label: "명령 가드 판정", href: `/companies/${companyId}/endpoints/audit`, location: "엔드포인트 > 감사", description: guardReason }],
    }),
    title: `Endpoint command confirm: ${tokens[0] ?? command}`, description: command, deviceId, toolName: ENDPOINT_SHELL_TOOL_NAME,
    commandTokens: tokens, prefixTokens: tokens, commandSha256: commandSha256(command), targetPath, guardReason,
    protectedWrite: isProtectedWritePath(ENDPOINT_SHELL_TOOL_NAME, targetPath), sessionKey: input.sessionKey,
  };
}
/** Server-derived request text from company-scoped DB records; absent server context yields null, which fails closed for destructive commands. */
async function authoritativeRequestContext(db: Db | undefined, companyId: string, body: EndpointTaskEnqueueBody): Promise<string | null> {
  if (body.issueId && db) {
    const [row] = await db.select({ title: issues.title, description: issues.description }).from(issues).where(and(eq(issues.id, body.issueId), eq(issues.companyId, companyId))).limit(1);
    return row ? [row.title, row.description].filter(Boolean).join("\n") || null : null;
  }
  if (!db || !body.collabThreadId) return null;
  const rows = await db.select({ body: collabMessages.body }).from(collabMessages).where(and(eq(collabMessages.threadId, body.collabThreadId), eq(collabMessages.companyId, companyId))).limit(20);
  return rows.length ? rows.map((r) => r.body).join("\n") : null;
}
type ApprovalConsumption = { companyId: string; deviceId: string; approvalId?: string; tokens: string[]; targetPath: string; sha: string; sessionKey: string };
/** Single-use consumption inside one transaction: an approved `approvals` row (explicit approvalId) or an exact-argv `once` grant. */
async function consumeApproval(db: Db, input: ApprovalConsumption): Promise<{ grantId: string; scope: string } | null> {
  const now = new Date(); const approvalId = input.approvalId;
  if (approvalId) {
    return db.transaction(async (tx) => {
      const [row] = await tx.select().from(approvals).where(and(eq(approvals.id, approvalId), eq(approvals.companyId, input.companyId))).for("update");
      const p = row?.payload;
      if (!row || !p || row.status !== "approved" || p.consumedAt || p.deviceId !== input.deviceId || p.commandSha256 !== input.sha || p.targetPath !== input.targetPath) return null;
      const [updated] = await tx.update(approvals).set({ payload: { ...p, consumedAt: now.toISOString() }, updatedAt: now }).where(and(eq(approvals.id, row.id), eq(approvals.status, "approved"))).returning({ id: approvals.id });
      return updated ? { grantId: updated.id, scope: "once" } : null;
    });
  }
  const grant = await approvalGrantScopeService(db).findMatchingGrant({ companyId: input.companyId, toolName: ENDPOINT_SHELL_TOOL_NAME, commandTokens: input.tokens, targetPath: input.targetPath, sessionKey: input.sessionKey });
  if (!grant || !matchesExactArgv(grant.prefixTokens ?? [], input.tokens)) return null;
  if (grant.scope !== "once") return { grantId: grant.id, scope: grant.scope };
  return db.transaction(async (tx) => {
    const [consumed] = await tx.update(approvalGrantScopes).set({ revokedAt: now })
      .where(and(eq(approvalGrantScopes.id, grant.id), eq(approvalGrantScopes.companyId, input.companyId), isNull(approvalGrantScopes.revokedAt))).returning({ id: approvalGrantScopes.id });
    return consumed ? { grantId: consumed.id, scope: "once" } : null;
  });
}

export async function gateEndpointTaskEnqueue(input: {
  db?: Db; companyId: string; deviceId: string; body: EndpointTaskEnqueueBody; actorId?: string | null; enqueue: () => Promise<{ taskId: string } & Record<string, unknown>>;
}): Promise<EndpointTaskGate> {
  const { db, companyId, deviceId, body, enqueue } = input;
  if (body.kind !== "shell_exec" || !body.command) {
    // Non-shell tasks keep the existing allowed-folder checks (enqueue) plus the path block rules.
    const deny = touchesSensitive(body.targetPath, "") ? "sensitive_path_access" : body.kind === "write_file" && isSystemWrite(body.targetPath, "") ? "system_write_path" : null;
    if (deny) return { outcome: "deny", reason: `${deny}: ${body.targetPath}` };
    return { outcome: "enqueued", task: await enqueue(), approved: false };
  }
  const [device] = db ? await db.select({ tokenHash: personalEndpointBots.tokenHash, folders: personalEndpointBots.allowedFoldersJson }).from(personalEndpointBots)
    .where(and(eq(personalEndpointBots.companyId, companyId), eq(personalEndpointBots.deviceId, deviceId))).limit(1) : [];
  const requestContext = await authoritativeRequestContext(db, companyId, body);
  const verdict = evaluateEndpointCommandGuard({ command: body.command, cwd: body.targetPath, grantedRoots: device?.folders.map((f) => f.path) ?? [], requestContext });
  if (verdict.effect === "Deny") return { outcome: "deny", reason: verdict.reason };
  if (verdict.effect === "Allow") return { outcome: "enqueued", task: await enqueue(), approved: false };
  const tokens = lex(body.command); const sha = commandSha256(body.command); const sessionKey = `endpoint-shell:${deviceId}`;
  const consumed = db ? await consumeApproval(db, { companyId, deviceId, approvalId: body.approvalId, tokens, targetPath: body.targetPath, sha, sessionKey }) : undefined;
  if (consumed) {
    const task = await enqueue(); // consumption precedes both enqueue and minting, so a replay can never mint a second attestation
    const attestation = device?.tokenHash ? mintEndpointApprovalAttestation({
      companyId, deviceId, taskId: task.taskId, commandSha256: sha, canonicalCwd: body.targetPath, grantId: consumed.grantId, scope: consumed.scope, expiresAtMs: Date.now() + MAX_APPROVAL_TTL_MS,
    }, device.tokenHash) : undefined;
    return { outcome: "enqueued", task, approved: true, attestation };
  }
  const payload = buildEndpointCommandApprovalPayload({ companyId, deviceId, command: body.command, tokens, targetPath: body.targetPath, guardReason: verdict.reason, sessionKey });
  let approvalId: string;
  if (db) {
    const [row] = await db.insert(approvals).values({ companyId, type: ENDPOINT_COMMAND_APPROVAL_TYPE, status: "pending", requestedByUserId: input.actorId ?? null, payload }).returning({ id: approvals.id });
    approvalId = row!.id;
  } else approvalId = randomUUID(); // memory pairing store: nothing durable to attach the card to
  const choices = buildServerApprovalChoices({ toolName: ENDPOINT_SHELL_TOOL_NAME, prefixTokens: tokens, commandTokens: tokens, targetPath: body.targetPath, sessionKey, protectedWrite: Boolean(payload.protectedWrite) });
  return { outcome: "approval_required", approvalId, reason: verdict.reason, choices };
}
