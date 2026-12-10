export type HttpAccessLogLevel = "error" | "warn" | "info" | "silent";

type HttpAccessLogInput = {
  method?: string | undefined;
  url?: string | undefined;
  statusCode: number;
  hasError?: boolean | undefined;
};

const NOISY_OPERATIONAL_PATHS = new Set([
  "/api/health",
  "/api/metrics",
  "/api/metrics/json",
]);

const NOISY_STATIC_EXACT_PATHS = new Set([
  "/favicon.ico",
  "/favicon.svg",
  "/index.html",
  "/manifest.json",
  "/robots.txt",
  "/vite.svg",
]);

const NOISY_STATIC_PREFIXES = [
  "/assets/",
  "/@vite/",
  "/@fs/",
  "/node_modules/",
  "/src/",
] as const;

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "auth",
  "authorization",
  "secret",
  "password",
  "jwt",
  "session",
  "sig",
  "signature",
  "otp",
  "clientsecret",
  "client_secret",
  "recipientemail",
  "recipient_email",
  "newpassword",
  "currentpassword",
  "confirmpassword",
  "passwordencrypted",
  "password_encrypted",
]);

function decodeQueryKey(key: string): string {
  if (!key.includes("%")) return key.toLowerCase();
  try {
    return decodeURIComponent(key).toLowerCase();
  } catch {
    return key.toLowerCase();
  }
}

function isSensitiveQueryKey(key: string): boolean {
  return key.length > 0 && SENSITIVE_QUERY_KEYS.has(decodeQueryKey(key));
}

export function redactSensitiveUrlQuery(url: string): string {
  const fragmentIndex = url.indexOf("#");
  const queryIndex = url.indexOf("?");
  if (queryIndex < 0 || (fragmentIndex >= 0 && queryIndex > fragmentIndex)) return url;

  const queryEnd = fragmentIndex >= 0 ? fragmentIndex : url.length;
  let segmentStart = queryIndex + 1;
  let copyFrom = queryIndex + 1;
  let redacted: string | null = null;

  while (segmentStart <= queryEnd) {
    const ampIndex = url.indexOf("&", segmentStart);
    const segmentEnd = ampIndex >= 0 && ampIndex < queryEnd ? ampIndex : queryEnd;
    const equalsIndex = url.indexOf("=", segmentStart);
    const keyEnd = equalsIndex >= 0 && equalsIndex < segmentEnd ? equalsIndex : segmentEnd;
    const key = url.slice(segmentStart, keyEnd);

    if (isSensitiveQueryKey(key)) {
      const prefix: string = redacted === null
        ? url.slice(0, segmentStart)
        : redacted + url.slice(copyFrom, segmentStart);
      redacted = `${prefix}${key}=[REDACTED]`;
      copyFrom = segmentEnd;
    }

    if (segmentEnd === queryEnd) break;
    segmentStart = segmentEnd + 1;
  }

  if (redacted === null) return url;
  return redacted + url.slice(copyFrom);
}

export function redactSensitiveQueryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactSensitiveQueryValue(item));
  if (!value || typeof value !== "object") return value;

  const result: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    result[key] = isSensitiveQueryKey(key) ? "[REDACTED]" : redactSensitiveQueryValue(nestedValue);
  }
  return result;
}

function pathWithoutQuery(url: string | undefined): string {
  if (!url) return "";
  const queryIndex = url.indexOf("?");
  return queryIndex >= 0 ? url.slice(0, queryIndex) : url;
}

function normalizePath(url: string | undefined): string {
  const path = pathWithoutQuery(url);
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function isNoisySuccessfulRequest(method: string | undefined, url: string | undefined): boolean {
  const normalizedMethod = method?.toUpperCase();
  if (normalizedMethod !== "GET" && normalizedMethod !== "HEAD") return false;

  const path = normalizePath(url);
  if (NOISY_OPERATIONAL_PATHS.has(path)) return true;
  if (NOISY_STATIC_EXACT_PATHS.has(path)) return true;
  return NOISY_STATIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function resolveHttpAccessLogLevel(input: HttpAccessLogInput): HttpAccessLogLevel {
  if (input.hasError || input.statusCode >= 500) return "error";
  if (input.statusCode >= 400) return "warn";
  return isNoisySuccessfulRequest(input.method, input.url) ? "silent" : "info";
}

export function omitResponseAccessLogField(value: Record<string, unknown>): Record<string, unknown> {
  const { res: _res, ...rest } = value;
  return rest;
}

export function serializeAccessLogRequest(req: {
  id?: unknown;
  method?: unknown;
  url?: unknown;
  originalUrl?: unknown;
}): Record<string, unknown> {
  const url = typeof req.originalUrl === "string" ? req.originalUrl : req.url;
  return {
    id: req.id,
    method: req.method,
    url: typeof url === "string" ? redactSensitiveUrlQuery(url) : url,
  };
}

export function serializeAccessLogResponse(res: { statusCode?: unknown }): Record<string, unknown> {
  return { statusCode: res.statusCode };
}
