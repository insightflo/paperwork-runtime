// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/import/{claude,codex,gemini,opencode}.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { parseJsonc } from "./jsonc-strip.js";
import { isRecord, keysOf, local, remote, stringArray, table, type ParseOptions, type ParsedFile } from "./parse.js";
import { parseToml } from "./toml-subset.js";

export type CliSource = "claude-user" | "claude-project" | "codex" | "gemini" | "opencode";

function serversOf(value: unknown, what: string): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error(`${what}_not_object`);
  return value;
}

function root(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("config_not_object");
  return value;
}

function optString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function claudeEntry(value: unknown) {
  const e = root(value);
  if (e.type === "stdio" || (e.type === undefined && e.command !== undefined)) {
    return local(e.command, e.args, e.env, e.cwd ?? null);
  }
  return remote(e.url, e.type === "sse" ? "sse" : "http", keysOf(e.headers, "headers"), e.headersHelper !== undefined);
}

export function parseClaudeProjectConfig(text: string, opts: ParseOptions = {}): ParsedFile {
  return table("mcp-json", serversOf(root(JSON.parse(text)).mcpServers, "mcpServers"), claudeEntry, opts);
}

/** `~/.claude.json`: global `mcpServers` plus (optionally) the `projects[projectPath].mcpServers` scope. */
export function parseClaudeUserConfig(text: string, opts: ParseOptions = {}): ParsedFile {
  const cfg = root(JSON.parse(text));
  const result = table("claude-user", serversOf(cfg.mcpServers, "mcpServers"), claudeEntry, opts);
  const projects = serversOf(cfg.projects, "projects");
  const path = opts.projectPath;
  if (path && projects && Object.hasOwn(projects, path)) {
    try {
      const scoped = table("claude-project", serversOf(root(projects[path]).mcpServers, "mcpServers"), claudeEntry, opts);
      result.entries.push(...scoped.entries);
      result.malformed ||= scoped.malformed;
    } catch {
      result.malformed = true;
    }
  }
  return result;
}

export function parseCodexConfig(text: string, opts: ParseOptions = {}): ParsedFile {
  const cfg = root(parseToml(text));
  return table("codex-config", serversOf(cfg.mcp_servers, "mcp_servers"), (value) => {
    const e = root(value);
    if (e.command !== undefined) {
      const envVars = Object.fromEntries(stringArray(e.env_vars, "env_vars").map((n) => [n, ""]));
      return local(e.command, e.args, { ...envVars, ...(isRecord(e.env) ? e.env : {}) }, e.cwd ?? null);
    }
    const headers = [
      ...keysOf(e.http_headers, "http_headers"),
      ...keysOf(e.env_http_headers, "env_http_headers"),
      ...(optString(e.bearer_token_env_var) === undefined ? [] : ["Authorization"]),
    ];
    return remote(e.url, "http", headers, e.http_headers_helper !== undefined);
  }, opts);
}

export function parseGeminiConfig(text: string, opts: ParseOptions = {}): ParsedFile {
  const cfg = root(JSON.parse(text));
  return table("gemini", serversOf(cfg.mcpServers, "mcpServers"), (value) => {
    const e = root(value);
    if (e.httpUrl !== undefined) return remote(e.httpUrl, "http", keysOf(e.headers, "headers"));
    if (e.url !== undefined) return remote(e.url, "sse", keysOf(e.headers, "headers"));
    return local(e.command, e.args, e.env, e.cwd ?? null);
  }, opts);
}

export function parseOpencodeConfig(text: string, opts: ParseOptions = {}): ParsedFile {
  const mcp = serversOf(root(parseJsonc(text)).mcp, "mcp");
  const nested = mcp?.servers;
  const looksLikeEntry = isRecord(nested) && (typeof nested.type === "string" || typeof nested.enabled === "boolean");
  const definitions = isRecord(nested) && !looksLikeEntry ? nested : mcp;
  return table("opencode", definitions, (value) => {
    const e = root(value);
    if (Object.keys(e).length === 1 && typeof e.enabled === "boolean") return null; // toggle only
    if (e.type === "local") {
      const argv = stringArray(e.command, "command");
      if (argv.length === 0) throw new Error("command_required");
      return local(argv[0], argv.slice(1), e.environment);
    }
    if (e.type === "remote") return remote(e.url, "http", keysOf(e.headers, "headers"));
    throw new Error("type_invalid");
  }, opts);
}

/** Unified entry point. Never throws: unreadable/malformed files yield `{ entries: [], malformed: true }`. */
export function parseCliMcpConfig(source: CliSource, text: string, opts: ParseOptions = {}): ParsedFile {
  try {
    switch (source) {
      case "claude-user": return parseClaudeUserConfig(text, opts);
      case "claude-project": return parseClaudeProjectConfig(text, opts);
      case "codex": return parseCodexConfig(text, opts);
      case "gemini": return parseGeminiConfig(text, opts);
      case "opencode": return parseOpencodeConfig(text, opts);
    }
  } catch {
    return { entries: [], malformed: true };
  }
}
