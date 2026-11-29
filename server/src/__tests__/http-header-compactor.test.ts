import { describe, expect, it } from "vitest";
import { compactHttpHeaders } from "../services/http-header-compactor.js";

describe("compactHttpHeaders", () => {
  it("handles empty headers", () => {
    expect(compactHttpHeaders({})).toEqual({
      headers: {},
      droppedCount: 0,
      redactedCount: 0,
      truncatedCount: 0,
      charsSaved: 0,
    });
  });

  it("redacts authorization, cookie, and api-key headers case-insensitively", () => {
    const result = compactHttpHeaders({
      Authorization: "Bearer secret-token",
      Cookie: "session=secret",
      "X-Api-Key": "api-key-secret",
      Accept: "application/json",
    });

    expect(result.headers).toEqual({
      Authorization: "[REDACTED]",
      Cookie: "[REDACTED]",
      "X-Api-Key": "[REDACTED]",
      Accept: "application/json",
    });
    expect(result.redactedCount).toBe(3);
    expect(result.droppedCount).toBe(0);
  });

  it("drops noise headers case-insensitively", () => {
    const result = compactHttpHeaders({
      "sec-ch-ua": '"Chromium";v="120"',
      "CF-RAY": "123abc",
      Accept: "application/json",
    });

    expect(result.headers).toEqual({ Accept: "application/json" });
    expect(result.droppedCount).toBe(2);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("truncates long header values with the truncation suffix", () => {
    const longValue = "x".repeat(80);
    const result = compactHttpHeaders({ "X-Long": longValue }, { maxValueChars: 40 });
    const compactedValue = result.headers["X-Long"];

    expect(compactedValue).toBe(`${"x".repeat(26)}...[truncated]`);
    expect(compactedValue).toHaveLength(40);
    expect(result.truncatedCount).toBe(1);
  });

  it("hard-slices long values when maxValueChars is too small for the suffix", () => {
    const result = compactHttpHeaders(
      { "X-Long": "x".repeat(30) },
      { maxValueChars: 10 },
    );

    expect(result.headers["X-Long"]).toBe("x".repeat(10));
    expect(result.truncatedCount).toBe(1);
  });

  it("joins string-array header values with comma separators", () => {
    const result = compactHttpHeaders({
      "X-Multi": ["one", "two", "three"],
    });

    expect(result.headers).toEqual({ "X-Multi": "one, two, three" });
    expect(result.truncatedCount).toBe(0);
  });

  it("skips undefined header values", () => {
    const result = compactHttpHeaders({
      Accept: "application/json",
      "X-Missing": undefined,
    });

    expect(result.headers).toEqual({ Accept: "application/json" });
    expect(result.headers).not.toHaveProperty("X-Missing");
    expect(result.charsSaved).toBe(0);
  });

  it("supports custom noise and sensitive headers", () => {
    const result = compactHttpHeaders(
      {
        "X-Custom-Noise": "remove-me",
        "X-Custom-Secret": "secret-value",
        Accept: "application/json",
      },
      {
        extraNoiseHeaders: ["x-custom-noise"],
        extraSensitiveHeaders: ["X-CUSTOM-SECRET"],
      },
    );

    expect(result.headers).toEqual({
      "X-Custom-Secret": "[REDACTED]",
      Accept: "application/json",
    });
    expect(result.droppedCount).toBe(1);
    expect(result.redactedCount).toBe(1);
  });

  it("honors dropNoise false and redactSensitive false", () => {
    const result = compactHttpHeaders(
      {
        "cf-ray": "123abc",
        authorization: "Bearer secret-token",
      },
      {
        dropNoise: false,
        redactSensitive: false,
      },
    );

    expect(result.headers).toEqual({
      "cf-ray": "123abc",
      authorization: "Bearer secret-token",
    });
    expect(result.droppedCount).toBe(0);
    expect(result.redactedCount).toBe(0);
  });

  it("redacts before dropping when a header is both sensitive and noise", () => {
    const result = compactHttpHeaders(
      { Cookie: "session=secret" },
      { extraNoiseHeaders: ["cookie"] },
    );

    expect(result.headers).toEqual({ Cookie: "[REDACTED]" });
    expect(result.redactedCount).toBe(1);
    expect(result.droppedCount).toBe(0);
  });

  it("sanitizes negative, NaN, and infinite maxValueChars to the default", () => {
    const longValue = "x".repeat(210);

    for (const maxValueChars of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      const result = compactHttpHeaders({ "X-Long": longValue }, { maxValueChars });
      expect(result.headers["X-Long"]).toHaveLength(200);
      expect(result.headers["X-Long"]?.endsWith("...[truncated]")).toBe(true);
    }
  });

  it("counts saved characters across dropped header keys and values", () => {
    const result = compactHttpHeaders({ "cf-ray": "abcdef" });

    expect(result.headers).toEqual({});
    expect(result.droppedCount).toBe(1);
    expect(result.charsSaved).toBe("cf-ray".length + "abcdef".length);
  });
});
