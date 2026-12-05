type PostgresPoolOptions = {
  idle_timeout?: number;
  connect_timeout?: number;
  max?: number;
};

const DEFAULT_IDLE_TIMEOUT_SECONDS = 20;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;
const MIN_POOL_MAX = 1;
const MAX_POOL_MAX = 100;
const DEFAULT_PRODUCTION_POOL_MAX = 25;
const POOL_MAX_ENV_KEYS = [
  "PAPERWORK_DB_POOL_MAX",
  "PAPERCLIP_DB_POOL_MAX",
  "PGPOOL_MAX",
  "PGMAX",
] as const;

function connectionUrlSearchParams(url: string): URLSearchParams | null {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return null;
  const fragmentStart = url.indexOf("#", queryStart + 1);
  return new URLSearchParams(
    url.slice(queryStart + 1, fragmentStart === -1 ? undefined : fragmentStart),
  );
}

function hasEnvOverride(name: string): boolean {
  const value = process.env[name];
  return value !== undefined && value !== "";
}

function hasOptionOverride(
  searchParams: URLSearchParams | null,
  option: string,
  envName: string,
): boolean {
  return hasEnvOverride(envName) || searchParams?.has(option) === true;
}

function parsePoolMax(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  const floored = Math.floor(parsed);
  if (floored < MIN_POOL_MAX) return undefined;
  return Math.min(MAX_POOL_MAX, floored);
}

function resolvePoolMax(searchParams: URLSearchParams | null): number | undefined {
  const queryMax = parsePoolMax(searchParams?.get("max"));
  if (queryMax !== undefined) return queryMax;

  for (const envKey of POOL_MAX_ENV_KEYS) {
    const envMax = parsePoolMax(process.env[envKey]);
    if (envMax !== undefined) return envMax;
  }

  const isTestEnv = Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";
  if (!isTestEnv && process.env.NODE_ENV === "production") {
    return DEFAULT_PRODUCTION_POOL_MAX;
  }

  return undefined;
}

export function createPostgresPoolOptions(url: string): PostgresPoolOptions {
  const searchParams = connectionUrlSearchParams(url);
  const options: PostgresPoolOptions = {};

  if (!hasOptionOverride(searchParams, "idle_timeout", "PGIDLE_TIMEOUT")) {
    options.idle_timeout = DEFAULT_IDLE_TIMEOUT_SECONDS;
  }
  if (!hasOptionOverride(searchParams, "connect_timeout", "PGCONNECT_TIMEOUT")) {
    options.connect_timeout = DEFAULT_CONNECT_TIMEOUT_SECONDS;
  }

  const max = resolvePoolMax(searchParams);
  if (max !== undefined) {
    options.max = max;
  }

  return options;
}
