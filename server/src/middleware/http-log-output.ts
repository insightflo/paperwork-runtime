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
  return {
    id: req.id,
    method: req.method,
    url: typeof req.originalUrl === "string" ? req.originalUrl : req.url,
  };
}

export function serializeAccessLogResponse(res: { statusCode?: unknown }): Record<string, unknown> {
  return { statusCode: res.statusCode };
}
