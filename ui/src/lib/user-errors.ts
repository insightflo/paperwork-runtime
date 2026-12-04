import { redactSensitiveText } from "@paperclipai/adapter-utils";

export type PaperworkErrorCategory =
  | "authentication"
  | "authorization"
  | "quota_throttled"
  | "connectivity"
  | "storage_io"
  | "timed_out"
  | "runtime_fault";

export type DiagnosticDomain = "HTTP" | "SYS" | "DB" | "APP";

export interface UserErrorDetails {
  category: PaperworkErrorCategory;
  message: string;
  reference: string | null;
}

interface ErrorShape {
  status: number | null;
  code: string | null;
  message: string;
}

const CATEGORY_COPY: Record<Exclude<PaperworkErrorCategory, "runtime_fault">, string> = {
  authentication:
    "Authentication expired or rejected. Re-authenticate the provider or workspace session.",
  authorization:
    "Access denied for this action. Verify workspace role or bot permissions.",
  quota_throttled:
    "Upstream rate limit or quota reached. Wait for reset or switch provider account.",
  connectivity:
    "Unable to reach the service endpoint. Check network connectivity and server health.",
  storage_io:
    "Storage write failed or disk quota exhausted. Free disk space and retry.",
  timed_out:
    "Operation timed out before completion. Check runtime logs and retry.",
};

const EMBEDDED_DIAG_RE = /\[diag:(PW-[A-Z0-9_-]{2,61})\]/;
const ERRNO_TOKEN_RE = /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ENOSPC|EDQUOT|EROFS|ETIMEDOUT|ABORT_ERR)\b/;
const SQLITE_CODE_RE = /\b(SQLITE_[A-Z0-9_]+)\b/;
const PG_SQLSTATE_RE = /\bSQLSTATE\[([0-9A-Z]{5})\]|\bcode[:=]\s*["']?([0-9]{2}[0-9A-Z]{3})\b/i;

const SYS_ERRNO_SET = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH",
  "ENOSPC", "EDQUOT", "EROFS", "ETIMEDOUT", "ABORT_ERR",
]);

function sanitizeToken(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function formatDiagnosticId(
  domain: DiagnosticDomain,
  ...segments: Array<string | number | null | undefined>
): string | null {
  const clean = segments.map(sanitizeToken).filter(Boolean);
  if (clean.length === 0) return null;
  return `PW-${domain}-${clean.join("-")}`.slice(0, 64);
}

const STRUCTURED_BODY_ERROR_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;

function normalizeBodyErrorCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!STRUCTURED_BODY_ERROR_RE.test(trimmed)) return null;
  return redactSensitiveText(trimmed) === trimmed ? trimmed : null;
}

function pickStructuredCode(
  rawCode: unknown,
  bodyCode: unknown,
  bodyError: unknown,
  explicitCode?: string | null,
): string | null {
  for (const candidate of [rawCode, bodyCode]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return normalizeBodyErrorCode(bodyError) ?? (explicitCode?.trim() || null);
}

function inspectErrorShape(error: unknown, explicitCode?: string | null): ErrorShape {
  if (typeof error === "string") {
    return { status: null, code: explicitCode?.trim() || null, message: error.trim() };
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as { status?: unknown; code?: unknown; message?: unknown; body?: { error?: unknown; code?: unknown } };
    const status = typeof rec.status === "number" ? rec.status : null;
    const code = pickStructuredCode(rec.code, rec.body?.code, rec.body?.error, explicitCode);
    const message = typeof rec.message === "string" ? rec.message.trim() : "";
    return { status, code, message };
  }
  return { status: null, code: explicitCode?.trim() || null, message: "" };
}

export function classifyPaperworkError(
  error: unknown,
  explicitCode?: string | null,
): PaperworkErrorCategory {
  const { status, code, message } = inspectErrorShape(error, explicitCode);
  if (status === 401) return "authentication";
  if (status === 403) return "authorization";
  if (status === 429) return "quota_throttled";
  if (status === 408 || status === 504) return "timed_out";
  if (status === 502 || status === 503) return "connectivity";

  const upperCode = code?.toUpperCase() ?? "";
  if (upperCode === "ECONNREFUSED" || upperCode === "ECONNRESET" || upperCode === "ENOTFOUND" || upperCode === "EHOSTUNREACH" || upperCode === "ENETUNREACH") {
    return "connectivity";
  }
  if (upperCode === "ENOSPC" || upperCode === "EDQUOT" || upperCode === "EROFS" || upperCode === "SQLITE_FULL") {
    return "storage_io";
  }
  if (upperCode === "ETIMEDOUT" || upperCode === "ABORT_ERR") return "timed_out";

  if (status === null && !upperCode && message) {
    if (/\b(?:unauthorized|invalid token|expired token|authentication failed)\b/i.test(message)) return "authentication";
    if (/\b(?:forbidden|permission denied|access denied)\b/i.test(message)) return "authorization";
    if (/\b(?:rate limit|too many requests|quota exceeded)\b/i.test(message)) return "quota_throttled";
    if (/\b(?:econnrefused|econnreset|enotfound|ehostunreach|network error|failed to fetch)\b/i.test(message)) return "connectivity";
    if (/\b(?:enospc|edquot|no space left|disk full|sqlite_full)\b/i.test(message)) return "storage_io";
    if (/\b(?:etimedout|timed out|timeout exceeded|aborted)\b/i.test(message)) return "timed_out";
  }
  return "runtime_fault";
}

export function extractErrorReference(
  error: unknown,
  explicitCode?: string | null,
): string | null {
  const { status, code, message } = inspectErrorShape(error, explicitCode);
  const embedded = EMBEDDED_DIAG_RE.exec(message);
  if (embedded) return embedded[1];

  if (status !== null && status >= 400) {
    return formatDiagnosticId("HTTP", status, code);
  }
  const upperCode = code?.toUpperCase() ?? "";
  if (upperCode) {
    if (SYS_ERRNO_SET.has(upperCode)) return formatDiagnosticId("SYS", upperCode);
    if (upperCode.startsWith("SQLITE_") || /^[0-9]{2}[0-9A-Z]{3}$/.test(upperCode)) {
      return formatDiagnosticId("DB", upperCode);
    }
    return formatDiagnosticId("APP", upperCode);
  }
  const errnoMatch = ERRNO_TOKEN_RE.exec(message);
  if (errnoMatch) return formatDiagnosticId("SYS", errnoMatch[1]);
  const sqliteMatch = SQLITE_CODE_RE.exec(message);
  if (sqliteMatch) return formatDiagnosticId("DB", sqliteMatch[1]);
  const pgMatch = PG_SQLSTATE_RE.exec(message);
  if (pgMatch) return formatDiagnosticId("DB", pgMatch[1] ?? pgMatch[2]);
  return null;
}

function containsInternalLeak(message: string): boolean {
  if (!message) return false;
  if (/\bat\s+[^\n]+:\d+(?::\d+)?/.test(message)) return true;
  if (/(?:\/Users\/|\/home\/|\/srv\/|\/var\/|\/etc\/|[A-Za-z]:\\)/.test(message)) return true;
  if (/\b(?:SELECT|INSERT|UPDATE|DELETE)\b.*\b(?:FROM|INTO|WHERE)\b/i.test(message)) return true;
  if (/\b(?:postgres|pg_catalog|sqlite_master|drizzle)\b/i.test(message)) return true;
  const trimmed = message.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function resolveSafeErrorMessage(
  category: PaperworkErrorCategory,
  rawMessage: string,
  fallback: string,
): string {
  if (category !== "runtime_fault") return CATEGORY_COPY[category];
  const cleaned = rawMessage.replace(EMBEDDED_DIAG_RE, "").replace(/^\s*[:\-]\s*/, "").trim();
  if (!cleaned || cleaned.length > 280 || containsInternalLeak(cleaned)) {
    return fallback;
  }
  return redactSensitiveText(cleaned);
}

export function userErrorDetails(
  error: unknown,
  fallback: string,
  explicitCode?: string | null,
): UserErrorDetails {
  const shape = inspectErrorShape(error, explicitCode);
  const category = classifyPaperworkError(error, explicitCode);
  return {
    category,
    message: resolveSafeErrorMessage(category, shape.message, fallback),
    reference: extractErrorReference(error, explicitCode),
  };
}
