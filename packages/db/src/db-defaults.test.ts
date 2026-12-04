import { describe, expect, it } from "vitest";
import {
  buildEmbeddedPostgresUrls,
  resolveDatabaseUrl,
  resolveDbBackupFilenamePrefix,
  resolveEmbeddedPostgresCredentials,
} from "./db-defaults.js";

describe("db-defaults", () => {
  it("preserves paperclip defaults for embedded postgres compatibility", () => {
    expect(resolveEmbeddedPostgresCredentials({})).toEqual({
      user: "paperclip",
      password: "paperclip",
      database: "paperclip",
    });

    expect(buildEmbeddedPostgresUrls(54329, {})).toEqual({
      user: "paperclip",
      password: "paperclip",
      database: "paperclip",
      adminConnectionString: "postgres://paperclip:paperclip@127.0.0.1:54329/postgres",
      connectionString: "postgres://paperclip:paperclip@127.0.0.1:54329/paperclip",
    });
  });

  it("applies PAPERWORK_DB_* overrides over PAPERCLIP_DB_* and URL-encodes special characters", () => {
    const urls = buildEmbeddedPostgresUrls(55432, {
      PAPERWORK_DB_USER: "paperwork",
      PAPERCLIP_DB_USER: "legacy-user",
      PAPERWORK_DB_PASSWORD: "p@ss:w/ord?#%",
      PAPERWORK_DB_NAME: "paperwork_prod",
    });

    expect(urls.user).toBe("paperwork");
    expect(urls.password).toBe("p@ss:w/ord?#%");
    expect(urls.database).toBe("paperwork_prod");
    expect(urls.adminConnectionString).toBe(
      "postgres://paperwork:p%40ss%3Aw%2Ford%3F%23%25@127.0.0.1:55432/postgres",
    );
    expect(urls.connectionString).toBe(
      "postgres://paperwork:p%40ss%3Aw%2Ford%3F%23%25@127.0.0.1:55432/paperwork_prod",
    );
  });

  it("resolves database URL with DATABASE_URL > PAPERWORK_DATABASE_URL > PAPERCLIP_DATABASE_URL precedence", () => {
    expect(
      resolveDatabaseUrl({
        DATABASE_URL: "postgres://primary/db",
        PAPERWORK_DATABASE_URL: "postgres://paperwork/db",
        PAPERCLIP_DATABASE_URL: "postgres://paperclip/db",
      }),
    ).toBe("postgres://primary/db");

    expect(
      resolveDatabaseUrl({
        DATABASE_URL: "  ",
        PAPERWORK_DATABASE_URL: "postgres://paperwork/db",
        PAPERCLIP_DATABASE_URL: "postgres://paperclip/db",
      }),
    ).toBe("postgres://paperwork/db");

    expect(
      resolveDatabaseUrl({
        PAPERWORK_DATABASE_URL: "",
        PAPERCLIP_DATABASE_URL: "postgres://paperclip/db",
      }),
    ).toBe("postgres://paperclip/db");

    expect(resolveDatabaseUrl({})).toBeUndefined();
  });

  it("keeps paperclip backup prefix default until Wave 3 and supports PAPERWORK_DB_BACKUP_PREFIX override", () => {
    expect(resolveDbBackupFilenamePrefix({})).toBe("paperclip");
    expect(
      resolveDbBackupFilenamePrefix({
        PAPERCLIP_DB_BACKUP_PREFIX: "legacy-bk",
      }),
    ).toBe("legacy-bk");
    expect(
      resolveDbBackupFilenamePrefix({
        PAPERWORK_DB_BACKUP_PREFIX: "paperwork",
        PAPERCLIP_DB_BACKUP_PREFIX: "legacy-bk",
      }),
    ).toBe("paperwork");
  });
});
