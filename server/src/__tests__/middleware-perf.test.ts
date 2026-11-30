import { describe, expect, it } from "vitest";
import {
  omitResponseAccessLogField,
  redactSensitiveQueryValue,
  redactSensitiveUrlQuery,
  resolveHttpAccessLogLevel,
  serializeAccessLogRequest,
  serializeAccessLogResponse,
} from "../middleware/http-log-output.js";

describe("middleware hot-path access logs", () => {
  it("silences successful health and metrics scrapes", () => {
    for (const url of [
      "/api/health",
      "/api/health?probe=1",
      "/api/health/",
      "/api/metrics",
      "/api/metrics/json",
    ]) {
      expect(resolveHttpAccessLogLevel({ method: "GET", url, statusCode: 200 })).toBe("silent");
    }
    expect(resolveHttpAccessLogLevel({ method: "HEAD", url: "/api/metrics", statusCode: 200 })).toBe("silent");
  });

  it("preserves warning and error logs on noisy operational endpoints", () => {
    expect(resolveHttpAccessLogLevel({ method: "GET", url: "/api/health", statusCode: 404 })).toBe("warn");
    expect(resolveHttpAccessLogLevel({ method: "GET", url: "/api/health", statusCode: 500 })).toBe("error");
    expect(resolveHttpAccessLogLevel({ method: "GET", url: "/api/health", statusCode: 200, hasError: true })).toBe("error");
  });

  it("silences successful static and Vite asset requests", () => {
    for (const url of [
      "/assets/index-B7x2.js",
      "/assets/app.css?v=1",
      "/@vite/client",
      "/@fs/Users/app/ui/src/main.tsx",
      "/node_modules/.vite/deps/react.js",
      "/src/main.tsx",
      "/favicon.ico",
      "/manifest.json",
    ]) {
      expect(resolveHttpAccessLogLevel({ method: "GET", url, statusCode: 200 })).toBe("silent");
    }
  });

  it("does not silence ordinary API polling, protected llms paths, mutations, or SPA routes", () => {
    for (const input of [
      { method: "GET", url: "/api/companies/c1/heartbeats/live", statusCode: 200 },
      { method: "GET", url: "/llms/agent-configuration.txt", statusCode: 200 },
      { method: "POST", url: "/api/health", statusCode: 200 },
      { method: "GET", url: "/ACME/issues", statusCode: 200 },
    ]) {
      expect(resolveHttpAccessLogLevel(input)).toBe("info");
    }
  });

  it("redacts sensitive query values while preserving benign parameters", () => {
    expect(redactSensitiveUrlQuery("/api/companies?token=abc123&foo=bar"))
      .toBe("/api/companies?token=[REDACTED]&foo=bar");
    expect(redactSensitiveUrlQuery("/api/companies?foo=bar&access_token=abc%2F%2B%3D&API_KEY=xyz&limit=50"))
      .toBe("/api/companies?foo=bar&access_token=[REDACTED]&API_KEY=[REDACTED]&limit=50");
  });

  it("redacts every sensitive query key including percent-encoded key names", () => {
    for (const key of [
      "token",
      "access_token",
      "refresh_token",
      "api_key",
      "apikey",
      "key",
      "auth",
      "authorization",
      "secret",
      "password",
      "jwt",
      "session",
      "sig",
      "signature",
    ]) {
      expect(redactSensitiveUrlQuery(`/x?${key}=secret&ok=1`)).toBe(`/x?${key}=[REDACTED]&ok=1`);
    }
    expect(redactSensitiveUrlQuery("/x?%61ccess_%74oken=secret"))
      .toBe("/x?%61ccess_%74oken=[REDACTED]");
  });

  it("leaves benign query strings and queryless paths unchanged", () => {
    const benign = "/api/runs?limit=50&status=queued";
    expect(redactSensitiveUrlQuery(benign)).toBe(benign);
    expect(redactSensitiveUrlQuery("/api/runs")).toBe("/api/runs");
  });

  it("redacts sensitive values in serialized request URLs without mutating the request", () => {
    const rawReq = {
      method: "GET",
      url: "/api/companies?token=abc123&limit=50",
      originalUrl: "/api/companies?token=abc123&limit=50",
    };

    expect(serializeAccessLogRequest(rawReq)).toEqual({
      id: undefined,
      method: "GET",
      url: "/api/companies?token=[REDACTED]&limit=50",
    });
    expect(rawReq.url).toBe("/api/companies?token=abc123&limit=50");
    expect(rawReq.originalUrl).toBe("/api/companies?token=abc123&limit=50");
  });

  it("redacts parsed query objects without mutating the original object", () => {
    const query = {
      token: "abc123",
      nested: { API_KEY: "xyz", ok: "1" },
      values: [{ secret: "shh" }, "plain"],
    };

    expect(redactSensitiveQueryValue(query)).toEqual({
      token: "[REDACTED]",
      nested: { API_KEY: "[REDACTED]", ok: "1" },
      values: [{ secret: "[REDACTED]" }, "plain"],
    });
    expect(query).toEqual({
      token: "abc123",
      nested: { API_KEY: "xyz", ok: "1" },
      values: [{ secret: "shh" }, "plain"],
    });
  });

  it("omits the response object while preserving error details and responseTime", () => {
    const err = new Error("boom");
    const result = omitResponseAccessLogField({
      res: { statusCode: 500 },
      err,
      responseTime: 17,
    });

    expect(result).not.toHaveProperty("res");
    expect(result).toMatchObject({ responseTime: 17 });
    expect(result.err).toBe(err);
  });

  it("serializes request and response metadata without headers, sockets, or bodies", () => {
    const rawReq = {
      id: 42,
      method: "POST",
      url: "/api/companies",
      originalUrl: "/api/companies?x=1",
      headers: { authorization: "secret" },
      socket: { remoteAddress: "127.0.0.1" },
      body: { token: "secret" },
    };
    const rawRes = {
      statusCode: 201,
      headers: { "set-cookie": "secret" },
      socket: { remoteAddress: "127.0.0.1" },
    };

    expect(serializeAccessLogRequest(rawReq)).toEqual({
      id: 42,
      method: "POST",
      url: "/api/companies?x=1",
    });
    expect(serializeAccessLogResponse(rawRes)).toEqual({ statusCode: 201 });
  });
});
