import { z } from "zod";
import { redactSecretText } from "../services/bot-audit-sanitize.js";

export const BOT_WS_SCHEMA_INFO = { version: "paperwork.bot.ws.v1", epoch: 1, fingerprint: "7c4f2a91e8b30d56" } as const;
export const BOT_WS_MAX_ERROR_REPORT_BYTES = 512;

const SAFE_TAG_RE = /^[a-zA-Z0-9_.-]+$/;
const SECRET_SHAPED_TAG_RE = /^(?:sk-[a-zA-Z0-9_-]{8,}|gh[pousr]_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|pw_[a-zA-Z0-9_-]{8,}|AKIA[0-9A-Z]{16})$/i;
const JWT_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_RE = /^[0-9a-f]{24,}$/i;
const HIGH_ENTROPY_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9_+/=-]{28,}$/;

export const telemetrySchema = z.object({
  os: z.string().trim().min(1).max(64).optional(), arch: z.string().trim().min(1).max(64).optional(),
  daemonVersion: z.string().trim().min(1).max(64).optional(), protocolVersion: z.number().int().min(1).max(100).optional(),
  uptimeSecs: z.number().finite().nonnegative().max(1e12).optional(), cpuPct: z.number().finite().min(0).max(10_000).optional(),
  memRssMb: z.number().finite().nonnegative().max(1e9).optional(), activeChildren: z.number().int().nonnegative().max(100_000).optional(),
  lastRttMs: z.number().finite().nonnegative().max(600_000).optional(),
}).strict();

export const terminalFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("heartbeat"), telemetry: telemetrySchema.optional() }).strict(),
  z.object({
    type: z.literal("command_ack"), commandId: z.string().trim().min(1).max(128),
    ok: z.boolean(), exitCode: z.number().int().optional(), error: z.string().max(4000).optional(),
  }).strict(),
]);

const endpointCliSchema = z.union([
  z.string().min(1),
  z.object({ id: z.string().min(1), binary: z.string().min(1), path: z.string().nullable(), available: z.boolean() }).strict(),
]);

const schemaInfoSchema = z.object({
  version: z.string().trim().min(1).max(64),
  epoch: z.number().int().min(1).max(10_000),
  fingerprint: z.string().trim().min(1).max(64),
}).strict();

const heartbeatSchema = z.object({
  type: z.literal("heartbeat"),
  detectedClis: z.array(endpointCliSchema).max(64),
  pendingOutboxCount: z.number().int().nonnegative().max(100_000),
  schema: schemaInfoSchema.optional(),
}).strict();

const linkErrorReportSchema = z.object({
  type: z.literal("link.error_report"),
  code: z.string().trim().min(1).max(48).regex(SAFE_TAG_RE),
  category: z.string().trim().min(1).max(32).regex(SAFE_TAG_RE),
  summary: z.string().trim().min(1).max(450),
}).strict();

export const endpointFrameSchema = z.discriminatedUnion("type", [heartbeatSchema, linkErrorReportSchema]);
export type SchemaInfo = z.infer<typeof schemaInfoSchema>;

export function hasSchemaMismatch(clientSchema?: SchemaInfo): boolean {
  if (!clientSchema) return false;
  return clientSchema.version !== BOT_WS_SCHEMA_INFO.version
    || clientSchema.epoch !== BOT_WS_SCHEMA_INFO.epoch
    || clientSchema.fingerprint !== BOT_WS_SCHEMA_INFO.fingerprint;
}

function isSensitiveShape(value: string): boolean {
  return SECRET_SHAPED_TAG_RE.test(value) || JWT_RE.test(value) || UUID_RE.test(value)
    || LONG_HEX_RE.test(value) || HIGH_ENTROPY_TOKEN_RE.test(value);
}

function redactSensitiveToken(token: string): string {
  const bare = token.replace(/^["'([{<]+|["')\]}>.,;:]+$/g, "");
  const absolutePath = (bare.startsWith("/") && bare.length > 1) || /^[A-Za-z]:[\\/]/.test(bare);
  return token.includes("@") || absolutePath || isSensitiveShape(bare) ? "[redacted]" : token;
}

function sanitizeTag(value: string, fallback: string): string {
  const trimmed = value.trim();
  const redacted = redactSecretText(trimmed);
  if (redacted !== trimmed || isSensitiveShape(redacted) || !SAFE_TAG_RE.test(redacted)) return fallback;
  return redacted;
}

function sanitizeSummary(summary: string): string {
  const flattened = summary.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const secretFree = redactSecretText(flattened);
  return secretFree.split(/\s+/).filter(Boolean).map(redactSensitiveToken).join(" ").trim() || "redacted";
}

export function sanitizeLinkErrorReport(
  frame: { code: string; category: string; summary: string },
  rawByteLength: number,
) {
  if (rawByteLength > BOT_WS_MAX_ERROR_REPORT_BYTES) {
    return { ok: false as const, code: "error_report_too_large" };
  }
  return {
    ok: true as const,
    report: {
      code: sanitizeTag(frame.code, "link_error"),
      category: sanitizeTag(frame.category, "transport"),
      summary: sanitizeSummary(frame.summary),
    },
  };
}
