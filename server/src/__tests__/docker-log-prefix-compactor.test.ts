import { describe, expect, it } from "vitest";
import { compactContainerLogs } from "../services/docker-log-prefix-compactor.js";

describe("compactContainerLogs", () => {
  it("returns an empty result for empty input", () => {
    expect(compactContainerLogs("")).toEqual({
      text: "",
      healthChecksDropped: 0,
      timestampsStripped: 0,
      prefixesCompacted: 0,
      charsSaved: 0,
    });
  });

  it("compacts Docker Compose api-1 prefixes and deduplicates consecutive prefixes", () => {
    const result = compactContainerLogs(
      [
        "api-1  | first line",
        "api-1  | second line",
        "worker_1  | job started",
        "worker_1  | job finished",
        "other  | separate",
      ].join("\n"),
    );

    expect(result.text).toBe(
      [
        "[api] first line",
        "  second line",
        "[worker] job started",
        "  job finished",
        "[other] separate",
      ].join("\n"),
    );
    expect(result.prefixesCompacted).toBe(2);
  });

  it("strips leading ISO-8601 timestamps from message bodies", () => {
    const result = compactContainerLogs(
      [
        "api-1  | 2026-02-17T12:34:56.123Z server started",
        "api-1  | 2026-02-17 12:34:57+00:00 ready",
      ].join("\n"),
    );

    expect(result.text).toBe(["[api] server started", "  ready"].join("\n"));
    expect(result.timestampsStripped).toBe(2);
  });

  it("drops health-check 200 lines while keeping health-check errors", () => {
    const result = compactContainerLogs(
      [
        "api-1  | GET /api/health 200",
        "api-1  | GET /api/health 500",
        "api-1  | HEAD /healthz 200",
      ].join("\n"),
    );

    expect(result.text).toBe("[api] GET /api/health 500");
    expect(result.healthChecksDropped).toBe(2);
  });

  it("keeps timestamps when stripTimestamps is false", () => {
    const result = compactContainerLogs("api-1  | 2026-02-17T12:34:56Z boot", {
      stripTimestamps: false,
    });

    expect(result.text).toBe("[api] 2026-02-17T12:34:56Z boot");
    expect(result.timestampsStripped).toBe(0);
  });

  it("keeps health-check 200 lines when dropHealthChecks is false", () => {
    const result = compactContainerLogs("api-1  | GET /api/health 200", {
      dropHealthChecks: false,
    });

    expect(result.text).toBe("[api] GET /api/health 200");
    expect(result.healthChecksDropped).toBe(0);
  });

  it("repeats prefixes when deduplicateConsecutivePrefix is false", () => {
    const result = compactContainerLogs(["api-1  | first", "api-1  | second"].join("\n"), {
      deduplicateConsecutivePrefix: false,
    });

    expect(result.text).toBe(["[api] first", "[api] second"].join("\n"));
    expect(result.prefixesCompacted).toBe(0);
  });

  it("normalizes CRLF line endings and preserves a trailing newline", () => {
    const result = compactContainerLogs("api-1  | first\r\napi-1  | second\r\n");

    expect(result.text).toBe("[api] first\n  second\n");
    expect(result.text).not.toContain("\r");
  });

  it("reports charsSaved accurately", () => {
    const rawLogs = [
      "api-1  | 2026-01-01T00:00:00Z boot",
      "api-1  | GET /api/health 200",
      "api-1  | done",
    ].join("\n");
    const result = compactContainerLogs(rawLogs);

    expect(result.text).toBe(["[api] boot", "  done"].join("\n"));
    expect(result.charsSaved).toBe(Math.max(0, rawLogs.length - result.text.length));
    expect(result.charsSaved).toBeGreaterThan(0);
  });
});
