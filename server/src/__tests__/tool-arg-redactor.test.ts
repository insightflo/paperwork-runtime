import { describe, expect, it } from "vitest";
import {
  DEFAULT_SENSITIVE_KEY_PATTERNS,
  redactToolArgs,
} from "../services/tool-arg-redactor.js";

describe("redactToolArgs", () => {
  it("does not mutate the input and returns cloned containers", () => {
    const input = {
      credentials: {
        password: "keep-this-secret",
        note: "visible",
      },
      safe: {
        nested: ["alpha", "beta"],
      },
    };

    const result = redactToolArgs(input);

    expect(input).toEqual({
      credentials: {
        password: "keep-this-secret",
        note: "visible",
      },
      safe: {
        nested: ["alpha", "beta"],
      },
    });
    expect(result.redacted).not.toBe(input);

    const redacted = result.redacted as {
      credentials: { password: string; note: string };
      safe: { nested: string[] };
    };
    expect(redacted.credentials).not.toBe(input.credentials);
    expect(redacted.safe).not.toBe(input.safe);
    expect(redacted.safe.nested).not.toBe(input.safe.nested);
  });

  it("redacts top-level and nested sensitive keys and records their paths", () => {
    const result = redactToolArgs({
      password: "top-secret",
      profile: {
        secretAnswer: "nested-secret",
        displayName: "visible",
      },
    });

    expect(result.redacted).toEqual({
      password: "[REDACTED]",
      profile: {
        secretAnswer: "[REDACTED]",
        displayName: "visible",
      },
    });
    expect(result.redactedPaths).toEqual(["password", "profile.secretAnswer"]);
    expect(result.redactedCount).toBe(2);
  });

  it("formats array-of-object paths with bracketed indexes", () => {
    const result = redactToolArgs({
      items: [
        { token: "first-token", value: 1 },
        { nested: { apiKey: "second-token" }, value: 2 },
      ],
    });

    expect(result.redacted).toEqual({
      items: [
        { token: "[REDACTED]", value: 1 },
        { nested: { apiKey: "[REDACTED]" }, value: 2 },
      ],
    });
    expect(result.redactedPaths).toEqual(["items[0].token", "items[1].nested.apiKey"]);
    expect(result.redactedCount).toBe(2);
  });

  it("matches sensitive keys case-insensitively while preserving original path casing", () => {
    const result = redactToolArgs({
      PASSWORD: "upper-secret",
      Headers: {
        Authorization: "bearer-secret",
        APIKEY: "api-key-secret",
        Accept: "application/json",
      },
    });

    expect(result.redacted).toEqual({
      PASSWORD: "[REDACTED]",
      Headers: {
        Authorization: "[REDACTED]",
        APIKEY: "[REDACTED]",
        Accept: "application/json",
      },
    });
    expect(result.redactedPaths).toEqual([
      "PASSWORD",
      "Headers.Authorization",
      "Headers.APIKEY",
    ]);
    expect(result.redactedCount).toBe(3);
  });

  it("uses custom sensitive key patterns and replacement text", () => {
    const result = redactToolArgs(
      {
        signingSecret: "custom-secret",
        password: "not-matched-by-custom-patterns",
        nested: {
          signingKey: "nested-custom-secret",
        },
      },
      {
        sensitiveKeyPatterns: ["signing"],
        replacement: "<hidden>",
      },
    );

    expect(result.redacted).toEqual({
      signingSecret: "<hidden>",
      password: "not-matched-by-custom-patterns",
      nested: {
        signingKey: "<hidden>",
      },
    });
    expect(result.redactedPaths).toEqual(["signingSecret", "nested.signingKey"]);
    expect(result.redactedCount).toBe(2);
  });

  it("passes clean JSON-like values through without redaction", () => {
    const input = {
      user: {
        name: "Ada",
        tags: ["ops", "editor"],
        active: true,
      },
      count: 2,
      missing: null,
    };

    const result = redactToolArgs(input);

    expect(result.redacted).toEqual(input);
    expect(result.redacted).not.toBe(input);
    expect(result.redactedPaths).toEqual([]);
    expect(result.redactedCount).toBe(0);
  });

  it("exports the documented default sensitive key patterns", () => {
    expect(DEFAULT_SENSITIVE_KEY_PATTERNS).toEqual([
      "password",
      "passwd",
      "secret",
      "token",
      "apikey",
      "api_key",
      "authorization",
      "cookie",
      "private_key",
      "privatekey",
      "credential",
      "access_key",
    ]);
  });
});
