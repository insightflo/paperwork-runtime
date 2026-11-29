import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "./client.js";
import { createPostgresPoolOptions } from "./postgres-pool-options.js";

const POOL_ENV_KEYS = ["PGIDLE_TIMEOUT", "PGCONNECT_TIMEOUT"] as const;
const originalEnv: Record<(typeof POOL_ENV_KEYS)[number], string | undefined> = {
  PGIDLE_TIMEOUT: process.env.PGIDLE_TIMEOUT,
  PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT,
};

type PoolOptions = {
  idle_timeout?: number;
  connect_timeout?: number;
};

function resetPoolEnv() {
  for (const key of POOL_ENV_KEYS) delete process.env[key];
}

function createDbPoolOptions(url: string): PoolOptions {
  return createDb(url).$client.options;
}

beforeEach(resetPoolEnv);

afterEach(() => {
  for (const key of POOL_ENV_KEYS) {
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
});
