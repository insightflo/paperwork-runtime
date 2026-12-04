export interface RedactTextOptions {
  emails?: boolean;
  keepUnscanned?: boolean;
}

interface TextSpan {
  start: number;
  end: number;
  mask: string;
}

const MASK_SECRET = "[redacted]";
const MASK_EMAIL = "[redacted-email]";
const MASK_UNSCANNED = "[unscanned]";
const MIN_DYNAMIC_SECRET_LEN = 6;
const MAX_JSON_SEGMENTS = 12;
const MAX_JSON_DEPTH = 24;

const literalVault = new Set<string>();

function addLiteralVariants(raw: string): void {
  literalVault.add(raw);
  try {
    const encoded = encodeURIComponent(raw);
    if (encoded !== raw) literalVault.add(encoded);
  } catch { /* ignore malformed UTF-16 */ }
  const escaped = JSON.stringify(raw).slice(1, -1);
  if (escaped !== raw) literalVault.add(escaped);
}

export function registerRuntimeSecrets(values: Iterable<string>, options: { allowShort?: boolean } = {}): void {
  const minLen = options.allowShort ? 1 : MIN_DYNAMIC_SECRET_LEN;
  for (const entry of values) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length >= minLen) addLiteralVariants(trimmed);
  }
}

export function clearRegisteredRuntimeSecretsForTests(): void {
  literalVault.clear();
}

const CREDENTIAL_LINE_PREFIX_RE =
  /(?:^|[\s,{])["']?(?:authorization|proxy-authorization|cookie|set-cookie|x-[a-z0-9-]*|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|token|credential)["']?\s*[:=]\s*["']?(?:bearer\s+|basic\s+|token\s+)?$/i;
const OPAQUE_TOKEN_CHAR_RE = /[A-Za-z0-9._~+/=-]/;
const URL_AUTHORITY_PREFIX_RE = /[a-z][a-z0-9+.-]*:\/\/$/i;

function collectRegisteredSpans(source: string, spans: TextSpan[]): void {
  if (literalVault.size === 0) return;
  const literals = [...literalVault].sort((a, b) => b.length - a.length);
  for (const literal of literals) {
    let from = 0;
    while (from < source.length) {
      const idx = source.indexOf(literal, from);
      if (idx < 0) break;
      let end = idx + literal.length;
      const inUrlAuthority =
        URL_AUTHORITY_PREFIX_RE.test(source.slice(Math.max(0, idx - 16), idx)) &&
        (end >= source.length || /[/:?#\s"'>]/.test(source[end] ?? ""));
      if (!inUrlAuthority) {
        const lineStart = source.lastIndexOf("\n", idx) + 1;
        if (CREDENTIAL_LINE_PREFIX_RE.test(source.slice(lineStart, idx))) {
          while (end < source.length && OPAQUE_TOKEN_CHAR_RE.test(source[end])) end += 1;
        }
      }
      spans.push({ start: idx, end, mask: MASK_SECRET });
      from = end;
    }
  }
}

function collectPemSpans(source: string, spans: TextSpan[]): void {
  let cursor = 0;
  while (cursor < source.length) {
    const begin = source.indexOf("-----BEGIN ", cursor);
    if (begin < 0) break;
    const headerEnd = source.indexOf("-----", begin + 11);
    if (headerEnd < 0 || headerEnd - begin > 64) { cursor = begin + 11; continue; }
    if (!source.slice(begin, headerEnd + 5).endsWith("PRIVATE KEY-----")) { cursor = headerEnd + 5; continue; }
    const endMarker = source.indexOf("-----END ", headerEnd + 5);
    const closeEnd = endMarker >= 0 ? source.indexOf("-----", endMarker + 9) : -1;
    if (closeEnd < 0 || closeEnd - endMarker > 64 || !source.slice(endMarker, closeEnd + 5).endsWith("PRIVATE KEY-----")) {
      spans.push({ start: begin, end: source.length, mask: MASK_UNSCANNED });
      break;
    }
    spans.push({ start: begin, end: closeEnd + 5, mask: MASK_SECRET });
    cursor = closeEnd + 5;
  }
}

const PATTERN_RULES: Array<[RegExp, number, string]> = [
  [/\b((?:proxy-)?authorization)\s*:\s*(?:(?:bearer|basic|token|digest|apikey)\s+)?([^\r\n"']+)/gi, 2, MASK_SECRET],
  [/\b(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi, 1, MASK_SECRET],
  [/\b((?:set-)?cookie)\s*:\s*([^\r\n"']+)/gi, 2, MASK_SECRET],
  [/\b[a-z][a-z0-9+.-]{1,15}:\/\/([^\s/@"':]+:[^\s/@"']+)@/gi, 1, MASK_SECRET],
  [/([?&](?:access_token|refresh_token|api_key|apikey|token|key|secret|password|passwd|sig|signature|code|auth)=)([^&#\s"'<>]+)/gi, 2, MASK_SECRET],
  [/\b(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+|(?:pcp_term_|pcp_bot_|pcp_|pwk_|ghp_|gho_|github_pat_|xox[baprs]-|whsec_|glpat-|npm_|AIza)[A-Za-z0-9._~+/=-]{6,}|sk-[A-Za-z0-9._-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g, 0, MASK_SECRET],
  [/((?:^|[\s,{])["']?(?:x-[a-z0-9-]*(?:auth|key|token|secret)|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|private[_-]?key|password|passwd|secret|credential|token)["']?\s*[:=]\s*["']?)([^\s"',;}\r\n]+)/gi, 2, MASK_SECRET],
];
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_CHAR_RE = /[A-Za-z0-9.-]/;
const EMAIL_DOMAIN_RE = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/;

function collectEmailSpans(source: string, spans: TextSpan[]): void {
  for (let cursor = 0; cursor < source.length;) {
    const at = source.indexOf("@", cursor);
    if (at < 0) break;
    let start = at;
    while (start > 0 && EMAIL_LOCAL_CHAR_RE.test(source[start - 1])) start -= 1;
    while (start < at && !/\w/.test(source[start])) start += 1;
    if (start < at && (start === 0 || !/\w/.test(source[start - 1]))) {
      let domEnd = at + 1;
      while (domEnd < source.length && EMAIL_DOMAIN_CHAR_RE.test(source[domEnd])) domEnd += 1;
      const match = EMAIL_DOMAIN_RE.exec(source.slice(at + 1, domEnd));
      if (match) {
        const end = at + 1 + match[0].length;
        spans.push({ start, end, mask: MASK_EMAIL });
        cursor = end;
        continue;
      }
    }
    cursor = at + 1;
  }
}

function pushGroupSpan(source: string, re: RegExp, group: number, mask: string, spans: TextSpan[]): void {
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const val = match[group];
    if (!val || val === MASK_SECRET || val === MASK_UNSCANNED || val === MASK_EMAIL) continue;
    const start = match.index + match[0].lastIndexOf(val);
    spans.push({ start, end: start + val.length, mask });
  }
}

const maskPriority = (m: string): number => (m === MASK_UNSCANNED ? 3 : m === MASK_SECRET ? 2 : 1);

function applySpans(source: string, spans: TextSpan[]): string {
  if (spans.length === 0) return source;
  spans.sort((a, b) => a.start - b.start || b.end - a.end || maskPriority(b.mask) - maskPriority(a.mask));
  const merged: TextSpan[] = [];
  for (const next of spans) {
    if (next.start >= next.end) continue;
    const prev = merged[merged.length - 1];
    if (!prev || next.start > prev.end || (next.start === prev.end && next.mask !== prev.mask)) {
      merged.push({ ...next });
      continue;
    }
    if (maskPriority(next.mask) > maskPriority(prev.mask)) {
      if (next.start > prev.start && next.end >= prev.end) {
        prev.end = next.start;
        merged.push({ ...next });
      } else {
        prev.mask = next.mask;
        prev.end = Math.max(prev.end, next.end);
      }
    } else {
      prev.end = Math.max(prev.end, next.end);
    }
  }
  let out = "";
  let pos = 0;
  for (const span of merged) {
    out += source.slice(pos, span.start) + span.mask;
    pos = span.end;
  }
  return out + source.slice(pos);
}

function redactPlainText(source: string, emails: boolean): string {
  const spans: TextSpan[] = [];
  collectRegisteredSpans(source, spans);
  collectPemSpans(source, spans);
  for (const [re, group, mask] of PATTERN_RULES) pushGroupSpan(source, re, group, mask, spans);
  if (emails) collectEmailSpans(source, spans);
  return applySpans(source, spans);
}

const SENSITIVE_JSON_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-[a-z0-9-]*(?:auth|key|token|secret)|.*(?:secret|password|passwd|token|api[_-]?key|apikey|credential|private[_-]?key))$/i;

function scrubJsonValue(root: unknown, emails: boolean): unknown {
  if (typeof root === "string") return redactPlainText(root, emails);
  if (typeof root !== "object" || root === null) return root;
  const cloneContainer = (v: object) => (Array.isArray(v) ? [...v] : { ...(v as Record<string, unknown>) });
  const cloned = cloneContainer(root);
  const stack: Array<{ target: unknown; depth: number }> = [{ target: cloned, depth: 0 }];
  while (stack.length > 0) {
    const { target, depth } = stack.pop()!;
    const isArr = Array.isArray(target);
    const keys = isArr ? (target as unknown[]).map((_, i) => i) : Object.keys(target as Record<string, unknown>);
    const rec = target as Record<string | number, unknown>;
    for (const k of keys) {
      const val = rec[k];
      if (!isArr && SENSITIVE_JSON_KEY_RE.test(String(k)) && (typeof val === "string" || typeof val === "number" || typeof val === "boolean")) {
        rec[k] = MASK_SECRET;
      } else if (typeof val === "string") {
        rec[k] = redactPlainText(val, emails);
      } else if (typeof val === "object" && val !== null) {
        if (depth + 1 > MAX_JSON_DEPTH) rec[k] = "[depth-limit]";
        else {
          const copy = cloneContainer(val);
          rec[k] = copy;
          stack.push({ target: copy, depth: depth + 1 });
        }
      }
    }
  }
  return cloned;
}

function indexJsonBrackets(source: string): Int32Array {
  const ends = new Int32Array(source.length);
  const braceStack: number[] = [];
  const bracketStack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") braceStack.push(i);
    else if (ch === "}") {
      const open = braceStack.pop();
      if (open !== undefined) ends[open] = i + 1;
    } else if (ch === "[") bracketStack.push(i);
    else if (ch === "]") {
      const open = bracketStack.pop();
      if (open !== undefined) ends[open] = i + 1;
    }
  }
  return ends;
}

export function redactEmbeddedJson(input: string, options: RedactTextOptions = {}): string {
  if (!input) return input;
  const emails = options.emails ?? false;
  const keepUnscanned = options.keepUnscanned ?? false;
  const bracketEnds = indexJsonBrackets(input);
  let out = "", pos = 0, segments = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch !== "{" && ch !== "[") continue;
    const end = bracketEnds[i];
    if (end === 0) {
      if (input.slice(i, i + 2) === "{\"" || input.slice(i, i + 2) === "[{") {
        return out + input.slice(pos, i) + (keepUnscanned ? redactPlainText(input.slice(i), emails) : MASK_UNSCANNED);
      }
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(input.slice(i, end)); } catch { continue; }
    if (++segments > MAX_JSON_SEGMENTS) {
      return out + input.slice(pos, i) + (keepUnscanned ? redactPlainText(input.slice(i), emails) : MASK_UNSCANNED);
    }
    out += input.slice(pos, i) + JSON.stringify(scrubJsonValue(parsed, emails));
    pos = end;
    i = end - 1;
  }
  return out + input.slice(pos);
}

export function redactSensitiveText(input: string, options: RedactTextOptions = {}): string {
  if (!input) return input;
  const withJson = input.includes("{") || input.includes("[") ? redactEmbeddedJson(input, options) : input;
  return redactPlainText(withJson, options.emails ?? false);
}

export function redactBeforeTruncate(input: string, maxChars: number, options: RedactTextOptions = {}): string {
  const redacted = redactSensitiveText(input, options);
  if (maxChars <= 0) return "";
  if (redacted.length <= maxChars) return redacted;
  let end = maxChars;
  const lastUnit = redacted.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) end -= 1;
  return redacted.slice(0, end);
}
