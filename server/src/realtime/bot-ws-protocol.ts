import { z } from "zod";
import type { LiveEventType } from "@paperwork/shared";
import { logger } from "../middleware/logger.js";
import { redactSecretText } from "../services/bot-audit-sanitize.js";
import { publishLiveEvent } from "../services/live-events.js";

export const BOT_WS_SCHEMA_INFO = { version: "paperwork.bot.ws.v1", epoch: 1, fingerprint: "7c4f2a91e8b30d56" } as const;
export const BOT_WS_MAX_ERROR_REPORT_BYTES = 512;
const ERROR_REPORT_WINDOW_MS = 60_000;
const ERROR_REPORT_MAX_PER_WINDOW = 10;
const CRASH_EVENT_SUMMARY_MAX = 160;
const CRASH_REPORTED_EVENT = "endpoint.crash_reported" as unknown as LiveEventType;
const CRASH_CODES = ["crash", "schema_mismatch", "wss_reconnect", "link_error"] as const;
const CRASH_REASONS = ["unhandled_panic", "unclean_exit", "schema_mismatch", "wss_reconnect", "link_error"] as const;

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
  // Drop-in descriptors are shape-checked and filtered by the pairing service before they are stored.
  z.object({ id: z.string().startsWith("dropin:").max(80) }).passthrough(),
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
  reason: z.string().trim().min(1).max(48).regex(SAFE_TAG_RE).optional(),
  consecutiveCount: z.number().int().min(1).max(10_000).optional(),
  uptimeSeconds: z.number().int().min(0).max(1_000_000_000).optional(),
}).strict();

export const endpointFrameSchema = z.discriminatedUnion("type", [heartbeatSchema, linkErrorReportSchema]);
export type SchemaInfo = z.infer<typeof schemaInfoSchema>;
export type LinkErrorReportFrame = z.infer<typeof linkErrorReportSchema>;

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

const clampEnum = <T extends string>(allowed: readonly T[], value: string | undefined): T | "link_error" =>
  allowed.find((entry) => entry === value) ?? "link_error";

function crashEventSummary(summary: string): string {
  const plain = summary.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f]/g, " ");
  return sanitizeSummary(plain).slice(0, CRASH_EVENT_SUMMARY_MAX);
}

export type ErrorReportQuota = { windowStart: number; count: number };

/** Sanitizes, rate-limits and acknowledges one `link.error_report`; the published crash event is telemetry only, never execution authority. */
export function handleEndpointErrorReportFrame<K>(input: {
  frame: LinkErrorReportFrame; rawBytes: number; scope: { companyId: string; deviceId: string };
  quotas: Map<K, ErrorReportQuota>; quotaKey: K; send: (data: string) => void; nowMs?: number;
}): void {
  const { frame, scope, quotas, quotaKey, send } = input;
  const reply = (body: Record<string, unknown>) => send(JSON.stringify(body));
  const sanitized = sanitizeLinkErrorReport(frame, input.rawBytes);
  if (!sanitized.ok) { reply({ type: "error", code: sanitized.code }); return; }
  const now = input.nowMs ?? Date.now();
  let quota = quotas.get(quotaKey);
  if (!quota || now - quota.windowStart >= ERROR_REPORT_WINDOW_MS) quota = { windowStart: now, count: 0 };
  quota.count += 1;
  quotas.set(quotaKey, quota);
  if (quota.count > ERROR_REPORT_MAX_PER_WINDOW) {
    reply({ type: "link.error_report.ack", ok: true, throttled: true, ts: new Date().toISOString() });
    return;
  }
  logger.warn({ companyId: scope.companyId, deviceId: scope.deviceId, ...sanitized.report }, "bot ws endpoint link error report");
  publishLiveEvent({ companyId: scope.companyId, type: CRASH_REPORTED_EVENT, payload: {
    deviceId: scope.deviceId, code: clampEnum(CRASH_CODES, frame.code), reason: clampEnum(CRASH_REASONS, frame.reason ?? frame.category),
    summary: crashEventSummary(frame.summary),
    ...(frame.consecutiveCount !== undefined ? { consecutiveCount: frame.consecutiveCount } : {}),
    ...(frame.uptimeSeconds !== undefined ? { uptimeSeconds: frame.uptimeSeconds } : {}),
  } });
  reply({ type: "link.error_report.ack", ok: true, ts: new Date().toISOString() });
}
