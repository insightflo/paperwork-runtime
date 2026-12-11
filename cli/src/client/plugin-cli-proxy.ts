// Portions adapted from get-bb/bb (apps/cli/src/plugin-cli-proxy.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

export interface PluginCliCommandEntry {
  name: string;
  summary: string;
  usage: string;
}

export interface PluginCliContributionEntry {
  pluginId: string;
  displayName: string;
  status: string;
  commands: PluginCliCommandEntry[];
}

export const PLUGIN_CLI_FETCH_TIMEOUTS_MS = [1000, 2000, 2000] as const;
export const PLUGIN_CLI_RETRY_BACKOFFS_MS = [150, 500] as const;
export const PLUGIN_CLI_EXECUTE_TIMEOUT_MS = 65 * 60 * 1000;

type FetchImpl = typeof fetch;

export interface PluginCliClientOptions {
  baseUrl: string;
  companyId: string;
  token?: string;
  fetchImpl?: FetchImpl;
}

export type PluginCliContributionsResult =
  | { outcome: "ok"; contributions: PluginCliContributionEntry[] }
  | { outcome: "unreachable"; cause: unknown; attempts: number; lastTimeoutMs: number }
  | { outcome: "unauthorized"; status: number }
  | { outcome: "invalid" };

const RETRYABLE_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/** Plugin-qualified label: the longest declared (hyphen-joined, <=3 words) command prefix of argv. */
export function pluginCommandLabel(entry: PluginCliContributionEntry, argv: readonly string[]): string {
  const declared = new Set(entry.commands.map((c) => c.name));
  for (let words = Math.min(3, argv.length); words > 0; words -= 1) {
    const candidate = argv.slice(0, words);
    if (declared.has(candidate.join("-"))) return [entry.pluginId, ...candidate].join(" ");
  }
  return entry.pluginId;
}

interface Diagnosis {
  blockedCode?: "EPERM" | "EACCES";
  timedOut: boolean;
  refused: boolean;
  retryable: boolean;
  messages: string[];
}

function diagnose(cause: unknown): Diagnosis {
  let blockedCode: "EPERM" | "EACCES" | undefined;
  let timedOut = false;
  let retryableCode = false;
  const messages: string[] = [];
  const terminal: Array<string | undefined> = [];
  const seen = new Set<object>();
  const pending: unknown[] = [cause];
  while (pending.length > 0) {
    const cur = pending.pop();
    if (typeof cur !== "object" || cur === null || seen.has(cur)) { terminal.push(undefined); continue; }
    seen.add(cur);
    const rec = cur as { cause?: unknown; code?: unknown; errors?: unknown; name?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? rec.code : undefined;
    if (code === "EPERM" || code === "EACCES") blockedCode ??= code;
    if (code !== undefined && RETRYABLE_CODES.has(code)) retryableCode = true;
    if (rec.name === "TimeoutError" || rec.name === "AbortError") timedOut = true;
    if (typeof rec.message === "string" && rec.message.length > 0) messages.push(rec.message);
    const children: unknown[] = [];
    if (rec.cause !== undefined && rec.cause !== null) children.push(rec.cause);
    if (Array.isArray(rec.errors)) children.push(...rec.errors);
    if (children.length === 0) { terminal.push(code); continue; }
    for (let i = children.length - 1; i >= 0; i -= 1) pending.push(children[i]);
  }
  const refused = terminal.length > 0 && terminal.every((c) => c === "ECONNREFUSED");
  return { blockedCode, timedOut, refused, retryable: blockedCode === undefined && !refused && (timedOut || retryableCode), messages };
}

/** Actionable, secret-free diagnosis for a failed connection. `secrets` are scrubbed from any echoed text. */
export function describeUnreachableServer(err: unknown, baseUrl: string, secrets: readonly string[] = []): string {
  const d = diagnose(err);
  let text: string;
  if (d.blockedCode !== undefined) {
    text = `Cannot reach Paperwork at ${baseUrl}: ${d.blockedCode} — the connection was blocked. Check sandbox or firewall rules for this shell.`;
  } else if (d.refused) {
    text = `Paperwork is not running at ${baseUrl} — start the server (ECONNREFUSED), then re-run this command.`;
  } else if (d.timedOut || d.retryable) {
    text = `Paperwork did not respond at ${baseUrl} (timeout) — it may be busy or unreachable. Your command did not run; re-run it.`;
  } else if (d.messages.some((m) => /ENOTFOUND|EAI_AGAIN/.test(m)) || JSON.stringify(err ?? "").includes("ENOTFOUND")) {
    text = `Cannot resolve the host for ${baseUrl} (DNS lookup failed) — check --api-base.`;
  } else {
    text = `Cannot reach Paperwork at ${baseUrl}: ${d.messages.length > 0 ? d.messages.join(": ") : String(err)}`;
  }
  return secrets.filter(Boolean).reduce((acc, s) => acc.split(s).join("[redacted]"), text);
}

function authHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return token ? { ...extra, authorization: `Bearer ${token}` } : extra;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function fetchPluginCliContributions(
  opts: PluginCliClientOptions & { sleep?: (ms: number) => Promise<void> },
): Promise<PluginCliContributionsResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/api/plugins/cli/contributions?companyId=${encodeURIComponent(opts.companyId)}`;
  for (let attempt = 0; attempt < PLUGIN_CLI_FETCH_TIMEOUTS_MS.length; attempt += 1) {
    const window = PLUGIN_CLI_FETCH_TIMEOUTS_MS[attempt]!;
    try {
      const res = await fetchImpl(url, { headers: authHeaders(opts.token), signal: AbortSignal.timeout(window) });
      if (res.status === 401 || res.status === 403) return { outcome: "unauthorized", status: res.status };
      if (!res.ok) return { outcome: "invalid" };
      const parsed = (await res.json()) as { contributions?: unknown } | null;
      if (!Array.isArray(parsed?.contributions)) return { outcome: "invalid" };
      return {
        outcome: "ok",
        contributions: parsed.contributions.filter((e): e is PluginCliContributionEntry =>
          typeof e === "object" && e !== null
          && typeof (e as { pluginId?: unknown }).pluginId === "string"
          && Array.isArray((e as { commands?: unknown }).commands)),
      };
    } catch (error) {
      const last = attempt === PLUGIN_CLI_FETCH_TIMEOUTS_MS.length - 1;
      if (last || !diagnose(error).retryable) return { outcome: "unreachable", cause: error, attempts: attempt + 1, lastTimeoutMs: window };
      await sleep(PLUGIN_CLI_RETRY_BACKOFFS_MS[attempt]!);
    }
  }
  return { outcome: "invalid" };
}

/** Enabled (ready) plugin entry declaring `name` (also matches `pluginId` or `pluginId.command`). */
export function findPluginCliCommand(entries: readonly PluginCliContributionEntry[], name: string): { entry: PluginCliContributionEntry; command: PluginCliCommandEntry } | null {
  for (const entry of entries) {
    if (entry.status !== "ready") continue;
    const command = entry.commands.find((c) => c.name === name);
    if (command) return { entry, command };
  }
  return null;
}

/** Plugin id of a non-ready (disabled/errored) plugin that declares `name`, else null. */
export function findDisabledPluginForCommand(entries: readonly PluginCliContributionEntry[], name: string): string | null {
  const match = entries.find((e) => e.status !== "ready" && e.commands.some((c) => c.name === name));
  return match?.pluginId ?? null;
}

export interface PluginCliRunOptions extends PluginCliClientOptions {
  pluginId: string;
  command: string;
  args: string[];
  signal?: AbortSignal;
}

export interface PluginCliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runPluginCliCommand(opts: PluginCliRunOptions): Promise<PluginCliRunResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(PLUGIN_CLI_EXECUTE_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetchImpl(`${opts.baseUrl.replace(/\/+$/, "")}/api/plugins/cli/execute`, {
      method: "POST",
      headers: authHeaders(opts.token, { "content-type": "application/json" }),
      body: JSON.stringify({ companyId: opts.companyId, pluginId: opts.pluginId, command: opts.command, args: opts.args }),
      signal,
    });
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: describeUnreachableServer(error, opts.baseUrl, opts.token ? [opts.token] : []) };
  }
  const body = (await res.json().catch(() => null)) as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; error?: unknown } | null;
  if (body === null || typeof body.exitCode !== "number") {
    const detail = typeof body?.error === "string" ? body.error : `Unexpected response from the plugin CLI endpoint (HTTP ${res.status})`;
    return { exitCode: 1, stdout: "", stderr: opts.token ? detail.split(opts.token).join("[redacted]") : detail };
  }
  return {
    exitCode: body.exitCode,
    stdout: typeof body.stdout === "string" ? body.stdout : "",
    stderr: typeof body.stderr === "string" ? body.stderr : "",
  };
}
