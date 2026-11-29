import { describe, expect, it } from "vitest";
import {
  isSensitiveEnvKey,
  sanitizeEnvDump,
} from "../services/env-dump-sanitizer.js";

describe("isSensitiveEnvKey", () => {
  it("detects sensitive keys case-insensitively", () => {
    expect(isSensitiveEnvKey("OPENAI_API_KEY")).toBe(true);
    expect(isSensitiveEnvKey("database_url")).toBe(true);
    expect(isSensitiveEnvKey("jwt_secret")).toBe(true);
    expect(isSensitiveEnvKey("DB_PASSWORD")).toBe(true);
    expect(isSensitiveEnvKey("AUTH0_CLIENT_SECRET")).toBe(true);
  });

  it("does not mark ordinary environment keys as sensitive", () => {
    expect(isSensitiveEnvKey("NODE_ENV")).toBe(false);
    expect(isSensitiveEnvKey("PATH")).toBe(false);
    expect(isSensitiveEnvKey("HOME")).toBe(false);
  });
});

describe("sanitizeEnvDump", () => {
  it("redacts common secret environment variables", () => {
    const result = sanitizeEnvDump([
      "OPENAI_API_KEY=sk-live-secret",
      "DATABASE_URL=postgres://user:pass@example.internal/db",
      "JWT_SECRET=super-secret",
      "DB_PASSWORD=db-secret",
      "NODE_ENV=production",
    ].join("\n"));

    expect(result.text).toBe([
      "OPENAI_API_KEY=[REDACTED]",
      "DATABASE_URL=[REDACTED]",
      "JWT_SECRET=[REDACTED]",
      "DB_PASSWORD=[REDACTED]",
      "NODE_ENV=production",
    ].join("\n"));
    expect(result.redactedCount).toBe(4);
    expect(result.droppedCount).toBe(0);
    expect(result.truncatedCount).toBe(0);
  });

  it("drops shell noise variables by default", () => {
    const result = sanitizeEnvDump([
      "LS_COLORS=rs=0:di=01;34",
      "LESS_TERMCAP_mb=bold",
      "LESS_TERMCAP_us=underline",
      "NODE_ENV=production",
    ].join("\n"));

    expect(result.text).toBe("NODE_ENV=production");
    expect(result.droppedCount).toBe(3);
    expect(result.redactedCount).toBe(0);
  });

  it("preserves safe variables, comments, and non-key-value lines untouched", () => {
    const input = [
      "# SECRET=value inside a comment is display text, not an env assignment",
      "NODE_ENV=production",
      "this is not a key-value line",
    ].join("\n");
    const result = sanitizeEnvDump(input);

    expect(result.text).toBe(input);
    expect(result.redactedCount).toBe(0);
    expect(result.droppedCount).toBe(0);
    expect(result.truncatedCount).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("truncates long PATH-style values inside the maxValueChars budget", () => {
    const longPath = `/usr/local/bin:${"x".repeat(200)}`;
    const result = sanitizeEnvDump(`PATH=${longPath}`, { maxValueChars: 40 });

    expect(result.text).toBe(`PATH=${longPath.slice(0, 26)}...[truncated]`);
    expect(result.text).toHaveLength("PATH=".length + 40);
    expect(result.truncatedCount).toBe(1);
  });

  it("hard-slices long values when maxValueChars is too small for the suffix", () => {
    const result = sanitizeEnvDump(`PATH=${"x".repeat(30)}`, { maxValueChars: 10 });

    expect(result.text).toBe(`PATH=${"x".repeat(10)}`);
    expect(result.truncatedCount).toBe(1);
  });

  it("keeps noise variables when dropNoiseVars is false", () => {
    const result = sanitizeEnvDump(
      [
        "LS_COLORS=rs=0:di=01;34",
        "LESS_TERMCAP_mb=bold",
        "NODE_ENV=production",
      ].join("\n"),
      { dropNoiseVars: false },
    );

    expect(result.text).toBe([
      "LS_COLORS=rs=0:di=01;34",
      "LESS_TERMCAP_mb=bold",
      "NODE_ENV=production",
    ].join("\n"));
    expect(result.droppedCount).toBe(0);
  });

  it("drops additional caller-supplied noise prefixes", () => {
    const result = sanitizeEnvDump(
      [
        "MYAPP_CACHE_DIR=/tmp/cache",
        "MYAPP_CACHE_TTL=30",
        "NODE_ENV=production",
      ].join("\n"),
      { extraNoisePrefixes: ["MYAPP_CACHE_"] },
    );

    expect(result.text).toBe("NODE_ENV=production");
    expect(result.droppedCount).toBe(2);
  });

  it("normalizes CRLF line endings before sanitizing", () => {
    const result = sanitizeEnvDump("NODE_ENV=production\r\n# comment\r\nLS_COLORS=noise\r\n");

    expect(result.text).toBe("NODE_ENV=production\n# comment\n");
    expect(result.text).not.toContain("\r");
    expect(result.droppedCount).toBe(1);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("sanitizes negative, NaN, and infinite maxValueChars to the default", () => {
    const input = `PATH=${"x".repeat(170)}`;

    for (const maxValueChars of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = sanitizeEnvDump(input, { maxValueChars });
      expect(result.text).toHaveLength("PATH=".length + 160);
      expect(result.text.endsWith("...[truncated]")).toBe(true);
      expect(result.truncatedCount).toBe(1);
    }
  });

  it("reports charsSaved from the original raw dump length", () => {
    const rawDump = "LS_COLORS=noise\r\nNODE_ENV=production\r\n";
    const result = sanitizeEnvDump(rawDump);

    expect(result.charsSaved).toBe(Math.max(0, rawDump.length - result.text.length));
    expect(result.charsSaved).toBeGreaterThan(0);
  });
});
