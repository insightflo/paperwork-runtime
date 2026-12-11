import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { eq } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { clientTerminals } from "@paperwork/db";
import { verifyDeviceBindingDb } from "../services/endpoint-bot-db-store.js";
import { verifyEndpointDpopRequest } from "../services/endpoint-bot-dpop.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TERMINAL_WS_PATH = /^\/api\/enterprise-bots\/terminals\/([^/]+)\/ws$/;
const ENDPOINT_WS_PATH = /^\/api\/endpoints\/([^/]+)\/ws$/;
const TOKEN_MAX_LENGTH = 256;
const SHA256_HEX_LENGTH = 64;

function sha256Hex(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const UNKNOWN_TOKEN_HASH = sha256Hex("");

function constantTimeTokenMatches(storedHash: string, rawToken: string): boolean {
  const presented = Buffer.from(sha256Hex(rawToken), "utf8");
  const stored = Buffer.from(storedHash, "utf8");
  if (presented.length !== stored.length || stored.length !== SHA256_HEX_LENGTH) return false;
  return timingSafeEqual(presented, stored);
}

function parseBearerToken(rawAuth: string | string[] | undefined): string | null {
  const header = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1] ?? "";
  if (token.length === 0 || token.length > TOKEN_MAX_LENGTH) return null;
  return token;
}

function readSingleHeader(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/[\r\n\0]/.test(trimmed) ? trimmed : null;
}

/** Upgrade URL as the client sees it; `normalizeDpopHtu` maps ws/wss to http/https before comparison. */
function wsUpgradeUrl(req: IncomingMessage, url: URL): string {
  const forwarded = readSingleHeader(req, "x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const secure = forwarded ? forwarded === "https" || forwarded === "wss" : "encrypted" in req.socket;
  return `${secure ? "wss" : "ws"}://${readSingleHeader(req, "host") ?? url.host}${url.pathname}`;
}

function dpopWsFailure(code: string): BotWsAuthFailure {
  return { ok: false, status: 401, statusLine: "401 Unauthorized", code };
}

export function matchTerminalWsPath(pathname: string): string | null {
  const match = TERMINAL_WS_PATH.exec(pathname);
  if (!match) return null;
  const terminalId = match[1] ?? "";
  return UUID_PATTERN.test(terminalId) ? terminalId : null;
}

export function matchEndpointWsPath(pathname: string): string | null {
  const match = ENDPOINT_WS_PATH.exec(pathname);
  if (!match) return null;
  let deviceId: string;
  try {
    deviceId = decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
  if (!deviceId || deviceId.length > 128 || deviceId.includes("..") || /[\s\\/?#\0]/.test(deviceId)) {
    return null;
  }
  return deviceId;
}

export type BotWsAuthSuccess =
  | {
      ok: true;
      kind: "terminal";
      terminalId: string;
      companyId: string;
      terminalKind: string;
      ownerUserId: string | null;
      teamId: string | null;
    }
  | {
      ok: true;
      kind: "endpoint";
      deviceId: string;
      companyId: string;
    };

export interface BotWsAuthFailure {
  ok: false;
  status: 400 | 401 | 403;
  statusLine: string;
  code: string;
}

export type BotWsAuthResult = BotWsAuthSuccess | BotWsAuthFailure;

export async function authorizeTerminalWsUpgrade(
  db: Db,
  req: IncomingMessage,
  url: URL,
  terminalId: string,
): Promise<BotWsAuthResult> {
  if (url.searchParams.has("token")) {
    return { ok: false, status: 400, statusLine: "400 Bad Request", code: "query_token_forbidden" };
  }
  const token = parseBearerToken(req.headers.authorization);
  if (!token) {
    return { ok: false, status: 401, statusLine: "401 Unauthorized", code: "terminal_token_rejected" };
  }

  const [row] = await db
    .select({
      id: clientTerminals.id,
      companyId: clientTerminals.companyId,
      kind: clientTerminals.kind,
      ownerUserId: clientTerminals.ownerUserId,
      teamId: clientTerminals.teamId,
      tokenHash: clientTerminals.tokenHash,
      status: clientTerminals.status,
      revokedAt: clientTerminals.revokedAt,
      dpopJkt: clientTerminals.dpopJkt,
    })
    .from(clientTerminals)
    .where(eq(clientTerminals.id, terminalId));

  if (!constantTimeTokenMatches(row?.tokenHash ?? UNKNOWN_TOKEN_HASH, token) || !row) {
    return { ok: false, status: 401, statusLine: "401 Unauthorized", code: "terminal_token_rejected" };
  }
  if (row.revokedAt !== null || row.status === "revoked") {
    return { ok: false, status: 403, statusLine: "403 Forbidden", code: "terminal_revoked" };
  }
  // Terminals have no pairing enrollment yet: enforce DPoP only once a key is bound (never via the global
  // require flag), so existing bearer-only terminals keep working during the rollout.
  if (row.dpopJkt !== null && row.dpopJkt !== undefined) {
    const dpop = verifyEndpointDpopRequest({ method: "GET", url: wsUpgradeUrl(req, url), accessToken: token,
      dpopHeader: req.headers.dpop, storedDpopJkt: row.dpopJkt });
    if (!dpop.ok) return dpopWsFailure(dpop.code);
  }

  return {
    ok: true,
    kind: "terminal",
    terminalId: row.id,
    companyId: row.companyId,
    terminalKind: row.kind,
    ownerUserId: row.ownerUserId,
    teamId: row.teamId,
  };
}

export async function authorizeEndpointWsUpgrade(
  db: Db,
  req: IncomingMessage,
  url: URL,
  deviceId: string,
): Promise<BotWsAuthResult> {
  if (url.searchParams.has("token")) {
    return { ok: false, status: 400, statusLine: "400 Bad Request", code: "query_token_forbidden" };
  }
  const token = parseBearerToken(req.headers.authorization);
  const companyId = readSingleHeader(req, "x-company-id");
  if (!token || !companyId) {
    return { ok: false, status: 401, statusLine: "401 Unauthorized", code: "invalid_device_credentials" };
  }

  const bound = await verifyDeviceBindingDb(db, { companyId, deviceId, token });
  if (!bound) {
    return { ok: false, status: 401, statusLine: "401 Unauthorized", code: "invalid_device_credentials" };
  }
  const dpop = verifyEndpointDpopRequest({ method: "GET", url: wsUpgradeUrl(req, url), accessToken: token,
    dpopHeader: req.headers.dpop, storedDpopJkt: bound.dpopJkt });
  if (!dpop.ok) return dpopWsFailure(dpop.code);

  return { ok: true, kind: "endpoint", deviceId, companyId };
}
