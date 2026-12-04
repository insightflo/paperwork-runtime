import { readPaperworkEnv, type EnvSource } from "@paperclipai/shared/env-compat";

export interface EmbeddedPostgresCredentials {
  user: string;
  password: string;
  database: string;
}

export interface EmbeddedPostgresUrls extends EmbeddedPostgresCredentials {
  adminConnectionString: string;
  connectionString: string;
}

/**
 * Resolve an explicit database URL from env (`DATABASE_URL` -> `PAPERWORK_DATABASE_URL` -> `PAPERCLIP_DATABASE_URL`).
 * Treats empty/whitespace-only values as unset.
 */
export function resolveDatabaseUrl(env: EnvSource = process.env): string | undefined {
  const direct = env.DATABASE_URL?.trim();
  if (direct) return direct;
  return readPaperworkEnv("PAPERWORK_DATABASE_URL", "PAPERCLIP_DATABASE_URL", env)?.trim() || undefined;
}

/**
 * Resolve embedded PostgreSQL role/password/database defaults.
 * Preserves `"paperclip"` defaults in Wave 2 so existing local embedded clusters continue working seamlessly.
 */
export function resolveEmbeddedPostgresCredentials(env: EnvSource = process.env): EmbeddedPostgresCredentials {
  return {
    user: readPaperworkEnv("PAPERWORK_DB_USER", "PAPERCLIP_DB_USER", env)?.trim() || "paperclip",
    password: readPaperworkEnv("PAPERWORK_DB_PASSWORD", "PAPERCLIP_DB_PASSWORD", env) ?? "paperclip",
    database: readPaperworkEnv("PAPERWORK_DB_NAME", "PAPERCLIP_DB_NAME", env)?.trim() || "paperclip",
  };
}

/** Build URL-encoded admin (`postgres`) and target database connection strings for embedded PostgreSQL. */
export function buildEmbeddedPostgresUrls(port: number, env: EnvSource = process.env): EmbeddedPostgresUrls {
  const creds = resolveEmbeddedPostgresCredentials(env);
  const auth = `${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.password)}@127.0.0.1:${port}`;
  return {
    ...creds,
    adminConnectionString: `postgres://${auth}/postgres`,
    connectionString: `postgres://${auth}/${encodeURIComponent(creds.database)}`,
  };
}

/**
 * Resolve database backup filename prefix.
 * Defaults to `"paperclip"` in Wave 2 so backup retention pruning continues matching live A1 backups until Wave 3.
 */
export function resolveDbBackupFilenamePrefix(env: EnvSource = process.env): string {
  return readPaperworkEnv("PAPERWORK_DB_BACKUP_PREFIX", "PAPERCLIP_DB_BACKUP_PREFIX", env)?.trim() || "paperclip";
}
