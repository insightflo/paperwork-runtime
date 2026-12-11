// Fail-closed SSRF / stdio egress policy for the central MCP gateway (BB W18-A1).
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { basename } from "node:path";

export interface EgressOptions {
  /** Explicit opt-in for plain-HTTP loopback targets (tests / local dev only). */
  allowLoopbackHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Injectable resolver (DNS rebinding tests). */
  resolver?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

export class McpEgressError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = "McpEgressError";
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["192.88.99.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const ALLOWED_PROTOCOLS = new Set(["https:", "http:"]);

/** Normalize `::ffff:a.b.c.d` (and its hex form) to dotted IPv4; otherwise return as-is. */
function normalizeIp(ip: string): string {
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(lower);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return lower;
}

export function isBlockedIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  const family = isIP(normalized);
  if (family === 0) return true; // fail closed on anything unparsable
  return blocked.check(normalized, family === 4 ? "ipv4" : "ipv6");
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function loopbackHttpAllowed(opts: EgressOptions): boolean {
  const env = opts.env ?? process.env;
  return opts.allowLoopbackHttp === true || env.PAPERWORK_MCP_GATEWAY_ALLOW_LOOPBACK_HTTP === "1";
}

/** Synchronous write-time guard. Returns the parsed URL or throws McpEgressError. */
export function assertSafeMcpEgressSyntax(rawUrl: string, opts: EgressOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new McpEgressError("invalid_url");
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new McpEgressError("scheme_not_allowed", `scheme ${url.protocol} is not allowed`);
  }
  if (url.username || url.password) throw new McpEgressError("userinfo_not_allowed");
  const host = stripBrackets(url.hostname).toLowerCase();
  if (!host) throw new McpEgressError("invalid_url");
  const loopback = LOOPBACK_HOSTS.has(host);
  if (loopback) {
    if (url.protocol === "http:" && loopbackHttpAllowed(opts)) return url;
    throw new McpEgressError("loopback_blocked");
  }
  if (url.protocol !== "https:") throw new McpEgressError("https_required");
  if (BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s)) || host === "local" || host === "internal") {
    throw new McpEgressError("internal_hostname_blocked");
  }
  if (isIP(normalizeIp(host)) !== 0 && isBlockedIp(host)) {
    throw new McpEgressError("blocked_ip", `address ${host} is in a blocked range`);
  }
  return url;
}

export interface PinnedEgressTarget {
  url: URL;
  pinnedAddresses: string[];
  /** Callers must fetch with `redirect: "error"` so a redirect cannot escape the check. */
  redirect: "error";
}

/** Connect-time re-check: resolves DNS and rejects ANY blocked address (anti DNS-rebinding). */
export async function assertSafeMcpEgressTarget(
  rawUrl: string,
  opts: EgressOptions = {},
): Promise<PinnedEgressTarget> {
  const url = assertSafeMcpEgressSyntax(rawUrl, opts);
  const host = stripBrackets(url.hostname).toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return { url, pinnedAddresses: [host], redirect: "error" };
  if (isIP(normalizeIp(host)) !== 0) return { url, pinnedAddresses: [host], redirect: "error" };
  const resolver = opts.resolver ?? ((h: string) => lookup(h, { all: true }));
  let records: Array<{ address: string }>;
  try {
    records = await resolver(host);
  } catch {
    throw new McpEgressError("dns_resolution_failed");
  }
  if (records.length === 0) throw new McpEgressError("dns_resolution_failed");
  for (const { address } of records) {
    if (isBlockedIp(address)) {
      throw new McpEgressError("blocked_ip", `${host} resolves to a blocked address`);
    }
  }
  return { url, pinnedAddresses: records.map((r) => r.address), redirect: "error" };
}

const SHELL_META = /[;|&$`<>\\()*?!\s]/u;

/** True when a stdio command contains shell metacharacters or `..` traversal. */
export function hasUnsafeStdioSyntax(command: string): boolean {
  return !command || SHELL_META.test(command) || command.split(/[\\/]/u).includes("..");
}

function stdioAllowlist(env: NodeJS.ProcessEnv): string[] {
  return (env.PAPERWORK_MCP_GATEWAY_STDIO_ALLOWLIST ?? "")
    .split(",").map((s) => s.trim()).filter(Boolean);
}

/** Local stdio guard: admin-only, disabled by default, allowlist-only, never via a shell. */
export function assertSafeMcpStdioCommand(
  command: string,
  opts: { env?: NodeJS.ProcessEnv } = {},
): { command: string; shell: false } {
  const env = opts.env ?? process.env;
  if (env.PAPERWORK_MCP_GATEWAY_STDIO_ENABLED !== "1") {
    throw new McpEgressError("stdio_disabled_by_policy");
  }
  if (hasUnsafeStdioSyntax(command)) {
    throw new McpEgressError("stdio_command_rejected");
  }
  const allowed = stdioAllowlist(env);
  const ok = allowed.some((entry) =>
    entry.includes("/") ? entry === command : entry === basename(command) && !command.includes("/"),
  );
  if (!ok) throw new McpEgressError("stdio_command_not_allowlisted");
  return { command, shell: false };
}

const SAFE_ENV_KEYS = new Set(["PATH", "HOME", "LANG", "TMPDIR", "LC_ALL", "TERM"]);
const SENSITIVE_ENV = /(^|_)(SECRET|TOKEN|API_?KEY|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY)S?($|_)|^(DATABASE_URL|BETTER_AUTH_SECRET|PAPERWORK_SECRETS_MASTER_KEY|AWS_|OPENAI_|ANTHROPIC_|GITHUB_|GOOGLE_|AZURE_)/iu;

/** Baseline-only host env + explicitly bound secret env values; sensitive host vars are dropped. */
export function sanitizeStdioEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || !SAFE_ENV_KEYS.has(key) || SENSITIVE_ENV.test(key)) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) out[key] = value;
  return out;
}
