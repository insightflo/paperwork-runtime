// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/import/contract.ts, parse.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import {
  McpEgressError,
  assertSafeMcpEgressSyntax,
  assertSafeMcpStdioCommand,
  hasUnsafeStdioSyntax,
  type EgressOptions,
} from "../egress-policy.js";

export type ImportSource = "claude-user" | "claude-project" | "mcp-json" | "codex-config" | "opencode" | "gemini";
export type PolicyStatus = "allowed" | "requires_stdio_opt_in" | "blocked";

/** Normalized importer entry. Raw header/env VALUES are never carried — names only. */
export interface ParsedEntry {
  source: ImportSource;
  name: string;
  kind: "local" | "remote";
  transport: "stdio" | "http" | "sse";
  url: string | null;
  command: string | null;
  args: string[];
  cwd: string | null;
  envVarNames: string[];
  headerNames: string[];
  hasHeadersHelper: boolean;
  malformed: boolean;
  policyStatus: PolicyStatus;
  policyReason: string | null;
}
export interface ParsedFile { entries: ParsedEntry[]; malformed: boolean }
export interface ParseOptions extends EgressOptions { projectPath?: string | null }

type Definition = Omit<ParsedEntry, "source" | "name">;
type Table = Record<string, unknown> | undefined;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringArray(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`${what}_not_string_array`);
  return value as string[];
}

/** Keys of a `{ name: value }` map; the values (possible secrets) are discarded. */
export function keysOf(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return [];
  if (!isRecord(value)) throw new Error(`${what}_not_object`);
  return Object.keys(value);
}

const MALFORMED: Definition = {
  kind: "local", transport: "stdio", url: null, command: null, args: [], cwd: null,
  envVarNames: [], headerNames: [], hasHeadersHelper: false, malformed: true,
  policyStatus: "blocked", policyReason: "malformed_entry",
};

/** Builds entries for every named server; an unparsable server becomes a blocked, malformed placeholder. */
export function table(
  source: ImportSource,
  values: Table,
  parse: (value: unknown) => Definition | null,
  opts: ParseOptions = {},
): ParsedFile {
  const file: ParsedFile = { entries: [], malformed: false };
  for (const [name, value] of Object.entries(values ?? {})) {
    let def: Definition | null;
    try {
      if (/\p{Cc}/u.test(name) || name.length === 0) throw new Error("name_invalid");
      def = parse(value);
    } catch {
      file.malformed = true;
      file.entries.push({ ...MALFORMED, source, name: name.replace(/\p{Cc}/gu, "?") });
      continue;
    }
    if (def !== null) file.entries.push(annotatePolicy({ ...def, source, name }, opts));
  }
  return file;
}

export function local(command: unknown, args: unknown, env: unknown, cwd: unknown = null): Definition {
  if (typeof command !== "string" || command.length === 0) throw new Error("command_required");
  if (cwd !== null && cwd !== undefined && typeof cwd !== "string") throw new Error("cwd_invalid");
  return {
    kind: "local", transport: "stdio", url: null, command,
    args: stringArray(args, "args"), cwd: typeof cwd === "string" ? cwd : null,
    envVarNames: keysOf(env, "env").sort(), headerNames: [], hasHeadersHelper: false,
    malformed: false, policyStatus: "allowed", policyReason: null,
  };
}

export function remote(url: unknown, transport: "http" | "sse", headers: string[], helper = false): Definition {
  if (typeof url !== "string" || url.length === 0) throw new Error("url_required");
  const names = [...new Map(headers.map((h) => [h.toLowerCase(), h])).values()].sort();
  return {
    kind: "remote", transport, url, command: null, args: [], cwd: null,
    envVarNames: [], headerNames: names, hasHeadersHelper: helper,
    malformed: false, policyStatus: "allowed", policyReason: null,
  };
}

const CREDENTIAL_QUERY = /token|key|secret|auth|passw|credential|signature|bearer|session|cookie|^pwd$|^jwt$|^sig$|^code$/iu;
const CREDENTIAL_ARG = /(^|[-_])(token|secret|password|passwd|api-?key|apikey|auth)(=|$)|^(sk-|ghp_|xox[bp]-|Bearer\s)/iu;

function blockedEntry(entry: ParsedEntry, reason: string, strip: Partial<ParsedEntry> = {}): ParsedEntry {
  return { ...entry, ...strip, policyStatus: "blocked", policyReason: reason };
}

/** Annotates an entry with the egress/stdio policy verdict; fails closed on anything unexpected. */
export function annotatePolicy(entry: ParsedEntry, opts: ParseOptions = {}): ParsedEntry {
  if (entry.malformed) return entry;
  if (entry.kind === "remote") {
    if (entry.hasHeadersHelper) return blockedEntry(entry, "headers_helper_not_importable");
    try {
      const url = assertSafeMcpEgressSyntax(entry.url ?? "", opts);
      if ([...url.searchParams.keys()].some((k) => CREDENTIAL_QUERY.test(k)) || url.hash) {
        return blockedEntry(entry, "url_may_contain_credentials", { url: null });
      }
      return entry;
    } catch (err) {
      const code = err instanceof McpEgressError ? err.code : "invalid_url";
      return blockedEntry(entry, code, code === "userinfo_not_allowed" ? { url: null } : {});
    }
  }
  if (entry.args.some((arg) => CREDENTIAL_ARG.test(arg))) {
    return blockedEntry(entry, "args_may_contain_credentials", { args: [] });
  }
  const command = entry.command ?? "";
  if (hasUnsafeStdioSyntax(command)) return blockedEntry(entry, "stdio_command_rejected");
  try {
    assertSafeMcpStdioCommand(command, { env: opts.env });
    return entry;
  } catch (err) {
    const code = err instanceof McpEgressError ? err.code : "stdio_command_rejected";
    return code === "stdio_disabled_by_policy"
      ? { ...entry, policyStatus: "requires_stdio_opt_in", policyReason: code }
      : blockedEntry(entry, code);
  }
}
