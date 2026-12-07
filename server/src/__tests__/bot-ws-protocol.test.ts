import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BOT_WS_MAX_ERROR_REPORT_BYTES,
  BOT_WS_SCHEMA_INFO,
  endpointFrameSchema,
  hasSchemaMismatch,
  sanitizeLinkErrorReport,
} from "../realtime/bot-ws-protocol.js";

const rustProtocol = readFileSync(new URL("../../../crates/bot-runtime/src/wss_protocol.rs", import.meta.url), "utf8");
const validReport = { type: "link.error_report", code: "schema_mismatch", category: "protocol", summary: "drift detected" };
const secrets = [
  ["jwt", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c"],
  ["uuid", "550e8400-e29b-41d4-a716-446655440000"],
  ["hex secret", "0123456789abcdef0123456789abcdef"],
  ["high entropy token", "aB3defghJKLMN9pqrstuvWXyz1234567"],
  ["local user address", "user@localhost"],
  ["absolute path", "/etc/passwd"],
  ["api key", "sk-abcdefghijklmnopqrstuvwxyz"],
  ["github token", "ghp_abcdefghijklmnopqrstuv"],
] as const;

function reportFor(frame: { code: string; category: string; summary: string }) {
  const out = sanitizeLinkErrorReport(frame, BOT_WS_MAX_ERROR_REPORT_BYTES);
  if (!out.ok) throw new Error(out.code);
  return out.report;
}

describe("bot ws protocol Rust/TypeScript parity", () => {
  it("uses the exact schema and budget literals declared by the Rust runtime", () => {
    expect(rustProtocol).toContain(`PROTOCOL_SCHEMA_VERSION: &str = "${BOT_WS_SCHEMA_INFO.version}"`);
    expect(rustProtocol).toContain(`PROTOCOL_SCHEMA_EPOCH: u32 = ${BOT_WS_SCHEMA_INFO.epoch}`);
    expect(rustProtocol).toContain(`PROTOCOL_SCHEMA_FINGERPRINT: &str = "${BOT_WS_SCHEMA_INFO.fingerprint}"`);
    expect(rustProtocol).toContain(`MAX_LINK_ERROR_REPORT_BYTES: usize = ${BOT_WS_MAX_ERROR_REPORT_BYTES}`);
  });
});

describe("endpointFrameSchema", () => {
  it("accepts endpoint heartbeats with and without schema negotiation", () => {
    const heartbeat = { type: "heartbeat", detectedClis: ["claude"], pendingOutboxCount: 0 };
    expect(endpointFrameSchema.safeParse(heartbeat).success).toBe(true);
    expect(endpointFrameSchema.safeParse({ ...heartbeat, schema: BOT_WS_SCHEMA_INFO }).success).toBe(true);
  });

  it("accepts a valid link.error_report", () => {
    expect(endpointFrameSchema.safeParse(validReport).success).toBe(true);
  });

  it.each([
    [{ code: "bad@code" }],
    [{ code: "bad/code" }],
    [{ category: "bad@cat" }],
    [{ category: "bad/cat" }],
    [{ unexpected: true }],
  ])("rejects unsafe tags and unknown strict fields: %j", (patch) => {
    expect(endpointFrameSchema.safeParse({ ...validReport, ...patch }).success).toBe(false);
  });
});

describe("sanitizeLinkErrorReport", () => {
  it.each(secrets)("falls back when %s appears in code or category", (_name, secret) => {
    const report = reportFor({ code: secret, category: secret, summary: "ordinary failure" });
    expect(report.code).toBe("link_error");
    expect(report.category).toBe("transport");
  });

  it.each(secrets)("redacts %s in summaries", (_name, secret) => {
    const report = reportFor({ code: "schema_mismatch", category: "protocol", summary: `before ${secret} after` });
    expect(report.summary).toContain("[redacted]");
    expect(report.summary).not.toContain(secret);
  });

  it("rejects reports over the wire byte budget", () => {
    expect(sanitizeLinkErrorReport({ code: "x", category: "y", summary: "z" }, BOT_WS_MAX_ERROR_REPORT_BYTES + 1))
      .toEqual({ ok: false, code: "error_report_too_large" });
  });
});

describe("hasSchemaMismatch", () => {
  it("treats a missing or exactly matching schema as compatible", () => {
    expect(hasSchemaMismatch()).toBe(false);
    expect(hasSchemaMismatch(BOT_WS_SCHEMA_INFO)).toBe(false);
  });

  it("detects epoch and fingerprint drift", () => {
    expect(hasSchemaMismatch({ ...BOT_WS_SCHEMA_INFO, epoch: BOT_WS_SCHEMA_INFO.epoch + 1 })).toBe(true);
    expect(hasSchemaMismatch({ ...BOT_WS_SCHEMA_INFO, fingerprint: "0000000000000000" })).toBe(true);
  });
});
