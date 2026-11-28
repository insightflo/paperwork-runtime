import { execFile } from "node:child_process";
import { getDbConnectionUrl, type Db } from "@paperclipai/db";
import { resolveRustBinary } from "../rust-binary-resolver.js";

const SETTLER_TIMEOUT_MS = 15_000;
const SETTLER_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const ALLOWED_SSL_MODES = new Set(["disable", "allow", "prefer"]);

export interface RustSettledRunReport {
  runId: string;
  companyId: string;
  issueId: string | null;
  workflowStepRunId: string | null;
  agentStatusReleased: {
    companyId: string;
    agentId: string;
    outcome: string;
  } | null;
}

export interface RustSettlerRecoverResult {
  processed: number;
  settled: RustSettledRunReport[];
}

export function resolveSettlerBin(): string | null {
  return resolveRustBinary("PAPERCLIP_SETTLER_BIN", "settler", "paperclip-settler");
}

function getPlainTcpPostgresUrl(db: Db): string {
  const rawUrl = getDbConnectionUrl(db);
  if (!rawUrl) {
    throw new Error("[settler] database_url_unavailable");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("[settler] database_url_invalid");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("[settler] database_url_not_postgres");
  }
  if (!parsed.hostname || parsed.searchParams.has("sslrootcert")) {
    throw new Error("[settler] database_url_not_plain_tcp");
  }
  const sslMode = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  if (sslMode && !ALLOWED_SSL_MODES.has(sslMode)) {
    throw new Error("[settler] database_url_sslmode_unsupported");
  }
  return rawUrl;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isAgentStatusReleased(value: unknown): value is NonNullable<RustSettledRunReport["agentStatusReleased"]> {
  return isRecord(value)
    && typeof value.companyId === "string"
    && typeof value.agentId === "string"
    && typeof value.outcome === "string";
}

function isRustSettledRunReport(value: unknown): value is RustSettledRunReport {
  return isRecord(value)
    && typeof value.runId === "string"
    && typeof value.companyId === "string"
    && isNullableString(value.issueId)
    && isNullableString(value.workflowStepRunId)
    && (value.agentStatusReleased === null || isAgentStatusReleased(value.agentStatusReleased));
}

function recoverResultShape(value: unknown): RustSettlerRecoverResult | null {
  if (!isRecord(value) || typeof value.processed !== "number" || !Number.isFinite(value.processed)) {
    return null;
  }
  if (!Array.isArray(value.settled)) return null;
  const settled: RustSettledRunReport[] = [];
  for (const item of value.settled) {
    if (!isRustSettledRunReport(item)) return null;
    settled.push(item);
  }
  return { processed: value.processed, settled };
}

/**
 * Delegates terminal-unsettled v1 run recovery to `paperclip-settler`.
 * The Rust settler is the strict SSOT: unavailable plain-TCP database access,
 * spawn/exit failure, invalid JSON, and response-shape mismatch all throw.
 */
export async function runRustSettlerRecoverOnce(
  db: Db,
  now: Date,
  graceMs: number,
): Promise<RustSettlerRecoverResult | null> {
  const bin = resolveSettlerBin();
  if (!bin) throw new Error("[settler] missing_binary");
  const dbUrl = getPlainTcpPostgresUrl(db);

  const normalizedGrace = Math.trunc(graceMs);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      bin,
      ["recover-once", "--now", now.toISOString(), "--grace-ms", String(normalizedGrace)],
      {
        env: { PATH: process.env.PATH ?? "", DATABASE_URL: dbUrl },
        timeout: SETTLER_TIMEOUT_MS,
        maxBuffer: SETTLER_MAX_BUFFER_BYTES,
      },
      (error, out, stderr) => {
        if (error) {
          const detail = typeof stderr === "string" && stderr.trim() ? stderr.trim() : error.message;
          reject(new Error(`[settler] spawn_or_exit_error (recover-once): ${detail}`));
          return;
        }
        resolve(out);
      },
    );
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("[settler] bad_json (recover-once)");
  }
  const shaped = recoverResultShape(parsed);
  if (shaped === null) {
    throw new Error("[settler] bad_shape (recover-once)");
  }
  return shaped;
}
