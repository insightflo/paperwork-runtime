import { redactSensitiveText } from "@paperclipai/adapter-utils";
import { sanitizeRecord } from "../../redaction.js";
import { redactLargeBase64Blobs } from "../../services/base64-blob-redactor.js";
import { readLangfuseConfig } from "./config.js";

export const SECRET_ORIGIN_REDACTED_MARKER = "[redacted:secret_origin]";
const TRUNCATED_SUFFIX = "...[truncated]";
const TRUNCATED_SUFFIX_BYTES = Buffer.byteLength(TRUNCATED_SUFFIX, "utf8");

export interface RedactFieldOptions {
  originClass?: string | null;
  secretBlocked?: boolean;
  maxBytes?: number;
  literalSecrets?: string[];
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, current) => {
    if (typeof current === "bigint") return current.toString();
    if (typeof current === "object" && current !== null) {
      if (seen.has(current)) return "[Circular]";
      seen.add(current);
    }
    return current;
  }) ?? "";
}

function serializeValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "object" && value !== null) {
    const sanitized = sanitizeRecord({ _: value })._;
    return safeJsonStringify(sanitized);
  }
  return String(value);
}

function scrubLiteralSecrets(text: string, extraLiterals: string[] | undefined): string {
  let result = text;
  const candidates = new Set<string>();
  const envSecret = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (envSecret && envSecret.length >= 8) candidates.add(envSecret);
  if (extraLiterals) {
    for (const secret of extraLiterals) {
      const trimmed = secret.trim();
      if (trimmed.length >= 8) candidates.add(trimmed);
    }
  }
  for (const literal of candidates) {
    if (result.includes(literal)) {
      result = result.split(literal).join("[redacted]");
    }
  }
  return result;
}

function clampMaxBytes(rawMaxBytes: number | undefined): number {
  const fallback = readLangfuseConfig().maxFieldBytes;
  const target = rawMaxBytes ?? fallback;
  if (!Number.isFinite(target)) return fallback;
  return Math.min(65_536, Math.max(256, Math.trunc(target)));
}

export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - TRUNCATED_SUFFIX_BYTES);
  if (budget === 0) return TRUNCATED_SUFFIX.slice(0, maxBytes);

  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return `${text.slice(0, lo)}${TRUNCATED_SUFFIX}`;
}

export function redactAndCapField(
  value: unknown,
  opts?: RedactFieldOptions,
): string | undefined {
  if (opts?.originClass === "secret" || opts?.secretBlocked === true) {
    return SECRET_ORIGIN_REDACTED_MARKER;
  }
  if (value === undefined || value === null) return undefined;

  const serialized = serializeValue(value);
  const withoutBase64 = redactLargeBase64Blobs(serialized).text;
  const withoutPatterns = redactSensitiveText(withoutBase64);
  const withoutLiterals = scrubLiteralSecrets(withoutPatterns, opts?.literalSecrets);
  const maxBytes = clampMaxBytes(opts?.maxBytes);
  return truncateUtf8Safe(withoutLiterals, maxBytes);
}
