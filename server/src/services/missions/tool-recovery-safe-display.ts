import { isSensitiveToolEnvKey } from "../tool-env-sensitivity.js";

const MAX_JSON_PARSE_CHARS = 32_768;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_ENTRIES = 100;
const SAFE_JSON_LABEL_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40}:)\s+([{\[][\s\S]*)$/;
const AUTH_KEY_RE = /^(?:proxy-)?authorization$/i;

export function displayRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function redactSecrets(text: string, sortedSecrets: string[]): string {
  for (const secret of sortedSecrets) text = text.split(secret).join("[REDACTED]");
  return text;
}
function sanitizePlainText(rawText: string, sortedSecrets: string[]): string {
  let text = redactSecrets(rawText, sortedSecrets);
  // A header value can contain a scheme, spaces and commas. Suppress the whole
  // diagnostic line tail rather than guessing which token is the credential.
  text = text.replace(/\b(?:proxy-)?authorization["']?\s*[=:]\s*[^\r\n]*/gi, "Authorization: [REDACTED]");
  // Fail closed whole-tail URL replacement: any whitespace, quote, backslash, backtick, @,
  // port, matrix param, non-http(s) scheme, or bare authority collapses the tail to [REDACTED_URL].
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[\s\S]*/i, (raw) => {
    if (/[\s<>"'`\\@]/.test(raw)) return "[REDACTED_URL]";
    const schemeEnd = raw.indexOf("://"), scheme = raw.slice(0, schemeEnd).toLowerCase();
    if (scheme !== "http" && scheme !== "https") return "[REDACTED_URL]";
    const rawAuthority = raw.slice(schemeEnd + 3).split(/[/?#]/, 1)[0] ?? "";
    if (!rawAuthority.includes(".") || rawAuthority.includes(":")) return "[REDACTED_URL]";
    try {
      const url = new URL(raw);
      if (url.username || url.password || url.port || !url.hostname.includes(".") || url.pathname.includes(";")) {
        return "[REDACTED_URL]";
      }
      url.search = ""; url.hash = ""; return url.toString();
    } catch { return "[REDACTED_URL]"; }
  });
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
  return text;
}
function sanitizeJsonValue(node: unknown, sortedSecrets: string[], depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) return "[TRUNCATED]";
  if (typeof node === "string") return sanitizePlainText(node, sortedSecrets);
  if (node === null || typeof node === "number" || typeof node === "boolean") return node;
  if (Array.isArray(node)) {
    const out = node.slice(0, MAX_JSON_ENTRIES).map((item) => sanitizeJsonValue(item, sortedSecrets, depth + 1));
    if (node.length > MAX_JSON_ENTRIES) out.push("[TRUNCATED]");
    return out;
  }
  const entries = Object.entries(node as Record<string, unknown>);
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of entries.slice(0, MAX_JSON_ENTRIES)) {
    const safeKey = sanitizePlainText(k, sortedSecrets);
    out[safeKey] = isSensitiveToolEnvKey(k) || AUTH_KEY_RE.test(k)
      ? "[REDACTED]" : sanitizeJsonValue(v, sortedSecrets, depth + 1);
  }
  if (entries.length > MAX_JSON_ENTRIES) out["[TRUNCATED]"] = "[TRUNCATED]";
  return out;
}
function trySanitizeJsonText(rawStr: string, sortedSecrets: string[]): string | null {
  const trimmed = rawStr.trim();
  let label = "", jsonCandidate = "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) jsonCandidate = trimmed;
  else {
    const m = trimmed.match(SAFE_JSON_LABEL_RE);
    if (!m) return null;
    const labelName = m[1]!.slice(0, -1);
    if (isSensitiveToolEnvKey(labelName) || AUTH_KEY_RE.test(labelName) || redactSecrets(m[1]!, sortedSecrets) !== m[1]!) return null;
    label = m[1]!; jsonCandidate = m[2]!;
  }
  if (jsonCandidate.length > MAX_JSON_PARSE_CHARS) return null;
  try {
    const parsed: unknown = JSON.parse(jsonCandidate);
    if (parsed === null || typeof parsed !== "object") return null;
    const serialized = JSON.stringify(sanitizeJsonValue(parsed, sortedSecrets));
    return redactSecrets(label ? `${label} ${serialized}` : serialized, sortedSecrets);
  } catch { return null; }
}
/** Display only. Never interpret the sanitized text as a command or a decision. */
export function toolRecoverySafeText(value: unknown, secrets: string[] = [], max = 600): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "unavailable";
  const rawStr = String(value);
  const sortedSecrets = secrets.filter(Boolean).sort((a, b) => b.length - a.length);
  const preRedacted = redactSecrets(rawStr, sortedSecrets);
  const text = trySanitizeJsonText(preRedacted, sortedSecrets) ?? sanitizePlainText(preRedacted, sortedSecrets);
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
