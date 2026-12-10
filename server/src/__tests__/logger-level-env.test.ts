import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.js";
import { buildLoggerConfig, resolveServerLogDir } from "../middleware/logger.js";

const ORIGINAL_ENV = { ...process.env };
const LOG_ENV_KEYS = [
  "LOG_LEVEL",
  "PAPERWORK_LOG_LEVEL",
  "PAPERCLIP_LOG_LEVEL",
  "PAPERWORK_LOG_CONSOLE_LEVEL",
  "PAPERCLIP_LOG_CONSOLE_LEVEL",
  "PAPERWORK_LOG_FILE_LEVEL",
  "PAPERCLIP_LOG_FILE_LEVEL",
  "PAPERWORK_LOG_DIR",
  "PAPERCLIP_LOG_DIR",
  "PAPERWORK_LOG_ARCHIVE_ENABLED",
  "PAPERWORK_LOG_ARCHIVE_DIR",
  "PAPERWORK_LOG_ARCHIVE_COMPRESS",
  "PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS",
];

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
  for (const key of LOG_ENV_KEYS) delete process.env[key];
  process.env.PAPERCLIP_CONFIG = path.join(os.tmpdir(), "paperwork-logger-level-env-nonexistent", "config.json");
}

beforeEach(resetEnv);
afterEach(() => {
  vi.restoreAllMocks();
  resetEnv();
});

describe("logger env wiring & config summary", () => {
  it("keeps exact default root/console/file levels when env vars are unset", () => {
    const cfg = buildLoggerConfig({});
    expect(cfg.level).toBe("debug");
    expect(cfg.consoleLevel).toBe("info");
    expect(cfg.fileLevel).toBe("debug");
    expect(cfg.targets[0]?.level).toBe("info");
    expect(cfg.targets[1]?.level).toBe("debug");
    expect(cfg.logFile).toBe(path.join(cfg.logDir, "server.log"));
  });

  it("wires PAPERWORK_LOG_LEVEL inheritance and per-stream overrides into pino targets", () => {
    const warnOnly = buildLoggerConfig({ PAPERWORK_LOG_LEVEL: "warn" });
    expect(warnOnly.level).toBe("warn");
    expect(warnOnly.targets[0]?.level).toBe("warn");
    expect(warnOnly.targets[1]?.level).toBe("warn");

    const split = buildLoggerConfig({
      PAPERWORK_LOG_LEVEL: "warn",
      PAPERWORK_LOG_CONSOLE_LEVEL: "error",
      PAPERWORK_LOG_FILE_LEVEL: "debug",
    });
    // Root level uses the most verbose active stream so pino forwards debug events to the file target.
    expect(split.level).toBe("debug");
    expect(split.targets[0]?.level).toBe("error");
    expect(split.targets[1]?.level).toBe("debug");
  });

  it("resolves PAPERWORK_LOG_DIR > PAPERCLIP_LOG_DIR for server.log destination", () => {
    const pwDir = path.join(os.tmpdir(), "pw-log-dir-primary");
    const pcDir = path.join(os.tmpdir(), "pc-log-dir-legacy");

    expect(resolveServerLogDir({ PAPERWORK_LOG_DIR: pwDir, PAPERCLIP_LOG_DIR: pcDir })).toBe(path.resolve(pwDir));
    expect(resolveServerLogDir({ PAPERCLIP_LOG_DIR: pcDir })).toBe(path.resolve(pcDir));

    const built = buildLoggerConfig({ PAPERWORK_LOG_DIR: pwDir });
    expect(built.logDir).toBe(path.resolve(pwDir));
    expect(built.logFile).toBe(path.join(path.resolve(pwDir), "server.log"));
    expect((built.targets[1]?.options as { destination: string }).destination).toBe(built.logFile);
  });

  it("falls back safely when PAPERWORK_LOG_LEVEL is invalid", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const built = buildLoggerConfig({ PAPERWORK_LOG_LEVEL: "not-a-level" });
    expect(built.level).toBe("debug");
    expect(built.targets[0]?.level).toBe("info");
    expect(built.targets[1]?.level).toBe("debug");
    expect(warnSpy).toHaveBeenCalled();
  });

  it("exposes resolved non-secret logLevel and logArchive summary on loadConfig()", () => {
    const defaults = loadConfig();
    expect(defaults.logLevel).toEqual({ level: "debug", consoleLevel: "info", fileLevel: "debug" });
    expect(defaults.logArchive.enabled).toBe(false);
    expect(defaults.logArchive.compress).toBe(true);
    expect(defaults.logArchive.retentionDays).toBe(0);

    process.env.PAPERWORK_LOG_LEVEL = "warn";
    process.env.PAPERWORK_LOG_CONSOLE_LEVEL = "error";
    process.env.PAPERWORK_LOG_ARCHIVE_ENABLED = "true";
    process.env.PAPERWORK_LOG_ARCHIVE_DIR = "/tmp/custom-archive-root";
    process.env.PAPERWORK_LOG_ARCHIVE_COMPRESS = "false";
    process.env.PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS = "90";

    const overridden = loadConfig();
    expect(overridden.logLevel).toEqual({ level: "warn", consoleLevel: "error", fileLevel: "warn" });
    expect(overridden.logArchive).toEqual({
      enabled: true,
      dir: path.resolve("/tmp/custom-archive-root"),
      compress: false,
      retentionDays: 90,
    });
  });
});
