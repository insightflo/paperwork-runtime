export const DEFAULT_SENSITIVE_HEADERS: readonly string[] = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
];

export const DEFAULT_NOISE_HEADERS: readonly string[] = [
  "accept-encoding",
  "accept-language",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "upgrade-insecure-requests",
  "nel",
  "report-to",
  "cf-ray",
  "alt-svc",
];

export type CompactHttpHeadersOptions = {
  dropNoise?: boolean;
  redactSensitive?: boolean;
  maxValueChars?: number;
  extraNoiseHeaders?: readonly string[];
  extraSensitiveHeaders?: readonly string[];
};

export type CompactHttpHeadersResult = {
  headers: Record<string, string>;
  droppedCount: number;
  redactedCount: number;
  truncatedCount: number;
  charsSaved: number;
};

const DEFAULT_MAX_VALUE_CHARS = 200;
const REDACTED_VALUE = "[REDACTED]";
const TRUNCATION_SUFFIX = "...[truncated]";

function normalizeMaxValueChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_VALUE_CHARS;
  }
  return Math.floor(value);
}

function normalizedHeaderSet(headers: readonly string[]): Set<string> {
  return new Set(headers.map((header) => header.toLowerCase()));
}

function truncateHeaderValue(value: string, maxValueChars: number): string {
  if (value.length <= maxValueChars) return value;
  if (maxValueChars >= TRUNCATION_SUFFIX.length) {
    return `${value.slice(0, maxValueChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  }
  return value.slice(0, maxValueChars);
}

export function compactHttpHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  options?: CompactHttpHeadersOptions,
): CompactHttpHeadersResult {
  const dropNoise = options?.dropNoise ?? true;
  const redactSensitive = options?.redactSensitive ?? true;
  const maxValueChars = normalizeMaxValueChars(options?.maxValueChars);
  const noiseHeaders = normalizedHeaderSet([
    ...DEFAULT_NOISE_HEADERS,
    ...(options?.extraNoiseHeaders ?? []),
  ]);
  const sensitiveHeaders = normalizedHeaderSet([
    ...DEFAULT_SENSITIVE_HEADERS,
    ...(options?.extraSensitiveHeaders ?? []),
  ]);
  const compactedHeaders: Record<string, string> = {};
  let droppedCount = 0;
  let redactedCount = 0;
  let truncatedCount = 0;
  let originalTotalChars = 0;
  let compactedTotalChars = 0;

  for (const [name, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;

    const value = typeof rawValue === "string" ? rawValue : rawValue.join(", ");
    originalTotalChars += name.length + value.length;

    const normalizedName = name.toLowerCase();
    let compactedValue = value;

    if (sensitiveHeaders.has(normalizedName) && redactSensitive) {
      compactedValue = REDACTED_VALUE;
      redactedCount += 1;
    } else if (noiseHeaders.has(normalizedName) && dropNoise) {
      droppedCount += 1;
      continue;
    } else if (value.length > maxValueChars) {
      compactedValue = truncateHeaderValue(value, maxValueChars);
      truncatedCount += 1;
    }

    compactedHeaders[name] = compactedValue;
    compactedTotalChars += name.length + compactedValue.length;
  }

  return {
    headers: compactedHeaders,
    droppedCount,
    redactedCount,
    truncatedCount,
    charsSaved: Math.max(0, originalTotalChars - compactedTotalChars),
  };
}
