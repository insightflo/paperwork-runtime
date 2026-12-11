/**
 * Secret-redaction helpers shared by enterprise bot audit logs and realtime WS error diagnostics.
 * Masks sensitive keys (`token`, `secret`, `password`, etc.) and raw token prefixes
 * (`pcp_term_*`, `pcp_bot_*`, bare `pcp_*`, `pwk_*`, `Bearer *`).
 * Also re-exports the fail-closed fingerprinting redactor (`LineRedactor`) from `./line-redactor.js`.
 */
export { LineRedactor, redactTextFingerprinted, secretFingerprint } from "./line-redactor.js";

export const AUDIT_SENSITIVE_KEY_PATTERN = /token|secret|password|authorization|apikey|api_key|credential/i;
export const RAW_TOKEN_VALUE_PATTERN =
  /\b(?:pcp_(?:(?:term_|bot_)[0-9a-zA-Z_-]+|[0-9a-zA-Z_-]{16,})|pwk_[0-9a-zA-Z_-]+)\b|Bearer\s+[^\s]+/gi;

export function redactSecretText(input: string): string {
  return input.replace(RAW_TOKEN_VALUE_PATTERN, (match) =>
    /^bearer\s+/i.test(match) ? "Bearer [REDACTED]" : "[REDACTED]",
  );
}

function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactSecretText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = AUDIT_SENSITIVE_KEY_PATTERN.test(k) ? "[REDACTED]" : sanitizeAuditValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function sanitizeAuditDetails(details: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!details || typeof details !== "object") return null;
  return sanitizeAuditValue(details) as Record<string, unknown>;
}
