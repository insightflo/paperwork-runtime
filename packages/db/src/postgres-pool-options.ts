type PostgresPoolOptions = {
  idle_timeout?: number;
  connect_timeout?: number;
};

const DEFAULT_IDLE_TIMEOUT_SECONDS = 20;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;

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

export function createPostgresPoolOptions(url: string): PostgresPoolOptions {
  const searchParams = connectionUrlSearchParams(url);
  const options: PostgresPoolOptions = {};

  if (!hasOptionOverride(searchParams, "idle_timeout", "PGIDLE_TIMEOUT")) {
    options.idle_timeout = DEFAULT_IDLE_TIMEOUT_SECONDS;
  }
  if (!hasOptionOverride(searchParams, "connect_timeout", "PGCONNECT_TIMEOUT")) {
    options.connect_timeout = DEFAULT_CONNECT_TIMEOUT_SECONDS;
  }

  return options;
}
