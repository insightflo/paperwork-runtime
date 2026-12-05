import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { createPostgresPoolOptions } from "./postgres-pool-options.js";

const POOL_ENV_KEYS = [
  "PGIDLE_TIMEOUT",
  "PGCONNECT_TIMEOUT",
  "PAPERWORK_DB_POOL_MAX",
  "PAPERCLIP_DB_POOL_MAX",
  "PGPOOL_MAX",
  "PGMAX",
] as const;
const ENV_RESTORE_KEYS = [...POOL_ENV_KEYS, "NODE_ENV", "VITEST"] as const;
const originalEnv: Record<(typeof ENV_RESTORE_KEYS)[number], string | undefined> = {
  PGIDLE_TIMEOUT: process.env.PGIDLE_TIMEOUT,
  PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT,
  PAPERWORK_DB_POOL_MAX: process.env.PAPERWORK_DB_POOL_MAX,
  PAPERCLIP_DB_POOL_MAX: process.env.PAPERCLIP_DB_POOL_MAX,
  PGPOOL_MAX: process.env.PGPOOL_MAX,
  PGMAX: process.env.PGMAX,
  NODE_ENV: process.env.NODE_ENV,
  VITEST: process.env.VITEST,
};

type PoolOptions = {
  idle_timeout?: number;
  connect_timeout?: number;
  max?: number;
};

function resetPoolEnv() {
  for (const key of POOL_ENV_KEYS) delete process.env[key];
}

function createDbPoolOptions(url: string): PoolOptions {
  return createDb(url).$client.options;
}

beforeEach(resetPoolEnv);

afterEach(() => {
  for (const key of ENV_RESTORE_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("createPostgresPoolOptions", () => {
  it("uses bounded idle and connect timeouts by default", () => {
    const url = "postgres://user:pass@example.com:5432/paperclip";

    expect(createPostgresPoolOptions(url)).toEqual({
      idle_timeout: 20,
      connect_timeout: 10,
    });
    expect(createDbPoolOptions(url)).toMatchObject({
      idle_timeout: 20,
      connect_timeout: 10,
    });
  });

  it("preserves postgres.js environment overrides", () => {
    process.env.PGIDLE_TIMEOUT = "7";
    process.env.PGCONNECT_TIMEOUT = "8";
    const url = "postgres://user:pass@example.com:5432/paperclip";

    expect(createPostgresPoolOptions(url)).toEqual({});
    expect(createDbPoolOptions(url)).toMatchObject({
      idle_timeout: 7,
      connect_timeout: 8,
    });
  });

  it("preserves connection-string overrides", () => {
    const url =
      "postgres://user:pass@example.com:5432/paperclip?idle_timeout=3&connect_timeout=4";

    expect(createPostgresPoolOptions(url)).toEqual({});
    expect(createDbPoolOptions(url)).toMatchObject({
      idle_timeout: 3,
      connect_timeout: 4,
    });
  });

  it("applies only the timeout that is not overridden", () => {
    process.env.PGIDLE_TIMEOUT = "7";
    const url = "postgres://user:pass@example.com:5432/paperclip";

    expect(createPostgresPoolOptions(url)).toEqual({ connect_timeout: 10 });
    expect(createDbPoolOptions(url)).toMatchObject({
      idle_timeout: 7,
      connect_timeout: 10,
    });
  });

  it("preserves query overrides for multi-host connection strings", () => {
    const url =
      "postgres://user:pass@db-1.example.com:5432,db-2.example.com:5433/paperclip?idle_timeout=3";

    expect(createPostgresPoolOptions(url)).toEqual({ connect_timeout: 10 });
    expect(createDbPoolOptions(url)).toMatchObject({
      idle_timeout: 3,
      connect_timeout: 10,
    });
  });

  it("parses PGMAX and ?max= as numeric values to avoid postgres.js string Array(max) bug", () => {
    process.env.PGMAX = "25";
    const baseUrl = "postgres://user:pass@example.com:5432/paperclip";

    expect(createPostgresPoolOptions(baseUrl)).toEqual({
      idle_timeout: 20,
      connect_timeout: 10,
      max: 25,
    });
    expect(createDbPoolOptions(baseUrl).max).toBe(25);
    expect(typeof createDbPoolOptions(baseUrl).max).toBe("number");

    delete process.env.PGMAX;
    const queryUrl = "postgres://user:pass@example.com:5432/paperclip?max=32";
    expect(createPostgresPoolOptions(queryUrl)).toEqual({
      idle_timeout: 20,
      connect_timeout: 10,
      max: 32,
    });
    expect(createDbPoolOptions(queryUrl).max).toBe(32);
    expect(typeof createDbPoolOptions(queryUrl).max).toBe("number");
  });

  it("follows pool max precedence (?max > PAPERWORK > PAPERCLIP > PGPOOL_MAX > PGMAX) and clamps [1, 100]", () => {
    process.env.PGMAX = "11";
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db").max).toBe(11);

    process.env.PGPOOL_MAX = "15";
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db").max).toBe(15);

    process.env.PAPERCLIP_DB_POOL_MAX = "20";
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db").max).toBe(20);

    process.env.PAPERWORK_DB_POOL_MAX = "25";
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db").max).toBe(25);

    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max=40").max).toBe(40);
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max=250").max).toBe(100);
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max=25.9").max).toBe(25);
  });

  it("ignores invalid, blank, or non-positive pool max values and falls through", () => {
    process.env.PGMAX = "18";
    process.env.PAPERWORK_DB_POOL_MAX = "not-a-number";
    process.env.PAPERCLIP_DB_POOL_MAX = "0";
    process.env.PGPOOL_MAX = "-5";

    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max= ").max).toBe(18);
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max=0").max).toBe(18);
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db?max=abc").max).toBe(18);

    delete process.env.PGMAX;
    process.env.PAPERWORK_DB_POOL_MAX = "NaN";
    expect(createPostgresPoolOptions("postgres://u:p@h:5432/db").max).toBeUndefined();
  });

  it("defaults max to 25 only in production outside Vitest, omitting it in test and development", () => {
    const url = "postgres://user:pass@example.com:5432/paperclip";

    process.env.NODE_ENV = "production";
    expect(createPostgresPoolOptions(url).max).toBeUndefined();

    delete process.env.VITEST;
    expect(createPostgresPoolOptions(url).max).toBe(25);

    process.env.NODE_ENV = "development";
    expect(createPostgresPoolOptions(url).max).toBeUndefined();
  });
});
