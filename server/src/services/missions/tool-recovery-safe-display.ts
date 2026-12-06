import { isSensitiveToolEnvKey } from "../tool-env-sensitivity.js";

export function displayRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const URL_SCHEME_RE = /\b([a-z][a-z0-9+.-]*):\/\//gi;

function isSafeHttpUrlToken(text: string, start: number, rawToken: string): string | null {
  if (!rawToken) return null;
  const prevChar = start > 0 ? text[start - 1]! : "";
  const afterToken = text.slice(start + rawToken.length);
  const nextChar = afterToken[0] ?? "";
  const quoted = prevChar === '"' || prevChar === "'";
  if (quoted) {
    if (nextChar !== prevChar || (afterToken.length > 1 && !/[\s,}\]):;]/.test(afterToken[1]!))) return null;
  } else if (nextChar !== "" && !/[\s,)}\];]/.test(nextChar)) {
    return null;
  }
  const afterScheme = rawToken.slice(rawToken.indexOf("://") + 3);
  const rawAuthority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (rawToken.includes("@") || !rawAuthority || !rawAuthority.includes(".") || rawAuthority.includes(":")) return null;
  if (!quoted && !afterScheme.includes("/") && nextChar !== "" && /^[\s\S]*?@/.test(afterToken.split("://", 1)[0] ?? "")) {
    return null;
  }
  try {
    const parsed = new URL(rawToken);
    if (parsed.username || parsed.password || parsed.port || !parsed.hostname.includes(".")) return null;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeUrls(text: string): string {
  let out = "";
  let cursor = 0;
  URL_SCHEME_RE.lastIndex = 0;
  while (true) {
    const match = URL_SCHEME_RE.exec(text);
    if (!match) break;
    const start = match.index;
    if (start < cursor) continue;
    out += text.slice(cursor, start);
    const scheme = (match[1] ?? "").toLowerCase();
    const rest = text.slice(start);
    if (scheme !== "http" && scheme !== "https") return `${out}[REDACTED_URL]`;
    const rawToken = rest.match(/^https?:\/\/[^\s<>"'`,;)}\]\\]+/i)?.[0] ?? "";
    const safeUrl = isSafeHttpUrlToken(text, start, rawToken);
    if (!safeUrl) return `${out}[REDACTED_URL]`;
    out += safeUrl;
    cursor = start + rawToken.length;
    URL_SCHEME_RE.lastIndex = cursor;
  }
  return out + text.slice(cursor);
}

/** Display only. Never interpret the sanitized text as a command or a decision. */
export function toolRecoverySafeText(value: unknown, secrets: string[] = [], max = 600): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "unavailable";
  let text = String(value);
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join("[REDACTED]");
  // A header value can contain a scheme, spaces and commas. Suppress the whole
  // diagnostic line tail rather than guessing which token is the credential.
  text = text.replace(/\b(?:proxy-)?authorization["']?\s*[=:]\s*[^\r\n]*/gi, "Authorization: [REDACTED]");
  // Fail closed for non-http(s) schemes and any ambiguous/credential-bearing URL
  // while preserving credential-free http(s) URLs inside JSON/diagnostic strings.
  text = sanitizeUrls(text);
  text = text.replace(/(["'])([\w-]+)\1\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\s]+)/g,
    (match, quote: string, key: string) => isSensitiveToolEnvKey(key) ? `${quote}${key}${quote}:"[REDACTED]"` : match);
  text = text.replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]");
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of text.matchAll(/([\w-]+)(\s*[=:]\s*|\s+)/g)) {
    if (!isSensitiveToolEnvKey(match[1])) continue;
    const start = match.index! + match[0].length;
    const value = text.slice(start).match(/^("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/);
    if (value) spans.push({ start, end: start + value[0].length });
  }
  for (const span of spans.reverse()) text = text.slice(0, span.start) + "[REDACTED]" + text.slice(span.end);
  return text.replace(/[\r\n\t]/g, " ").replace(/`/g, "'").slice(0, max);
}
export function toolRecoveryHiddenValues(config: unknown): string[] {
  const values: string[] = [];
  const walk = (value: unknown, hidden = false, depth = 0) => {
    if (depth > 8) return;
    if (typeof value === "string") { if (hidden && value) values.push(value); return; }
    if (Array.isArray(value)) { value.slice(0, 100).forEach(v => walk(v, hidden, depth + 1)); return; }
    for (const [key, child] of Object.entries(displayRecord(value)).slice(0, 100))
      walk(child, hidden || key === "env" || key === "headers" || isSensitiveToolEnvKey(key), depth + 1);
  };
  walk(config);
  return values;
}
export function toolRecoveryPathFacts(value: unknown, secrets: string[], depth = 0): Record<string, string> {
  const result: Record<string, string> = {};
  if (depth > 3) return result;
  for (const [key, child] of Object.entries(displayRecord(value)).slice(0, 30)) {
    if (isSensitiveToolEnvKey(key)) continue;
    if (typeof child === "string" && /(?:path|dir|file|url)$/i.test(key)) result[key] = toolRecoverySafeText(child, secrets);
    else if (child && typeof child === "object" && !Array.isArray(child)) {
      for (const [nested, text] of Object.entries(toolRecoveryPathFacts(child, secrets, depth + 1))) result[`${key}.${nested}`] = text;
    }
  }
  return Object.fromEntries(Object.entries(result).slice(0, 30));
}
