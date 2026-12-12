import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import * as p from "@clack/prompts";
import pc from "picocolors";
import { and, eq, like, sql } from "drizzle-orm";
import { authAccounts, authSessions, authUsers, authVerifications, createDb, type Db } from "@paperwork/db";
import { readConfig } from "../config/store.js";

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;
export const SCRYPT_N = 16384;
export const SCRYPT_R = 16;
export const SCRYPT_P = 1;
export const SCRYPT_KEYLEN = 64;
export const SCRYPT_MAXMEM = 128 * SCRYPT_N * SCRYPT_R * 2;

const MAX_STDIN_BYTES = 4096;

export class PasswordResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordResetError";
  }
}

export function validateNewPassword(raw: string): string {
  if (raw.length === 0) throw new PasswordResetError("Password must not be empty.");
  if (raw.length < MIN_PASSWORD_LENGTH || raw.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordResetError(`Password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters long.`);
  }
  if (raw.includes("\0")) throw new PasswordResetError("Password must not contain NUL bytes.");
  return raw;
}

function deriveKey(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const params = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: SCRYPT_MAXMEM };
    scrypt(password.normalize("NFKC"), salt, SCRYPT_KEYLEN, params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Better Auth compatible: the hex salt string (not its bytes) is the scrypt salt. */
export async function hashCredentialPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const key = await deriveKey(password, salt);
  return `${salt}:${key.toString("hex")}`;
}

export async function verifyCredentialPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts as [string, string];
  if (salt.length === 0 || salt.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(salt)) return false;
  if (!/^[0-9a-f]{128}$/i.test(keyHex)) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await deriveKey(password, salt);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function generateStrongPassword(): string {
  return randomBytes(18).toString("base64url");
}

export function resolveResetDbUrl(configPath?: string, explicitDbUrl?: string): string | null {
  const explicit = explicitDbUrl?.trim();
  if (explicit) return explicit;
  const fromEnv = process.env.DATABASE_URL?.trim();
  if (fromEnv) return fromEnv;
  const config = readConfig(configPath);
  if (config?.database.mode === "postgres") {
    return config.database.connectionString?.trim() || null;
  }
  if (config?.database.mode === "embedded-postgres") {
    const port = config.database.embeddedPostgresPort ?? 54329;
    return `postgres://paperclip:paperclip@127.0.0.1:${port}/paperclip`;
  }
  return null;
}

export interface ResetPasswordDbOptions {
  email: string; newPassword: string; keepSessions?: boolean; createCredential?: boolean;
}

export interface ResetPasswordDbResult {
  userId: string; email: string; credentialCreated: boolean; revokedSessions: number; revokedResetTokens: number;
}

export async function resetUserPasswordInDb(
  db: Db,
  opts: ResetPasswordDbOptions,
): Promise<ResetPasswordDbResult> {
  const normalizedEmail = opts.email.trim().toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes("@")) {
    throw new PasswordResetError("A valid email address is required.");
  }
  const hashed = await hashCredentialPassword(validateNewPassword(opts.newPassword));

  return db.transaction(async (tx) => {
    const users = await tx
      .select({ id: authUsers.id, email: authUsers.email })
      .from(authUsers)
      .where(sql`lower(trim(${authUsers.email})) = ${normalizedEmail}`);
    if (users.length === 0) throw new PasswordResetError("User not found for the specified email.");
    if (users.length > 1) {
      throw new PasswordResetError("Multiple user accounts match the specified email; resolve duplicates before resetting.");
    }
    const user = users[0]!;
    const now = new Date();

    const accounts = await tx
      .select({ id: authAccounts.id })
      .from(authAccounts)
      .where(and(eq(authAccounts.userId, user.id), eq(authAccounts.providerId, "credential")));
    if (accounts.length > 1) throw new PasswordResetError("Multiple credential accounts found for this user.");

    let credentialCreated = false;
    if (accounts.length === 1) {
      await tx
        .update(authAccounts)
        .set({ password: hashed, updatedAt: now })
        .where(eq(authAccounts.id, accounts[0]!.id));
    } else {
      if (!opts.createCredential) {
        throw new PasswordResetError("User does not have a credential account. Re-run with --create-credential to attach one.");
      }
      await tx.insert(authAccounts).values({
        id: randomUUID(),
        accountId: user.id,
        providerId: "credential",
        userId: user.id,
        password: hashed,
        createdAt: now,
        updatedAt: now,
      });
      credentialCreated = true;
    }

    let revokedSessions = 0;
    if (opts.keepSessions !== true) {
      const removed = await tx.delete(authSessions).where(eq(authSessions.userId, user.id)).returning({ id: authSessions.id });
      revokedSessions = removed.length;
    }

    const removedTokens = await tx
      .delete(authVerifications)
      .where(and(like(authVerifications.identifier, "reset-password:%"), eq(authVerifications.value, user.id)))
      .returning({ id: authVerifications.id });

    return {
      userId: user.id,
      email: user.email,
      credentialCreated,
      revokedSessions,
      revokedResetTokens: removedTokens.length,
    };
  });
}

export interface ResetPasswordCommandOptions {
  config?: string; email?: string; dbUrl?: string; passwordStdin?: boolean; generate?: boolean;
  keepSessions?: boolean; createCredential?: boolean;
  stdinStream?: AsyncIterable<Buffer | string>; isTTY?: boolean;
}

async function readSingleLineStdin(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.length;
    if (total > MAX_STDIN_BYTES) throw new PasswordResetError("Password input is too large.");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (raw.includes("\r") || raw.includes("\n")) {
    throw new PasswordResetError("Password input must be a single line.");
  }
  return raw;
}

async function promptNewPassword(): Promise<string | null> {
  const first = await p.password({ message: "New password" });
  if (p.isCancel(first)) return cancelReset();
  const second = await p.password({ message: "Confirm new password" });
  if (p.isCancel(second)) return cancelReset();
  if (first !== second) throw new PasswordResetError("Passwords do not match.");
  return first;
}

function cancelReset(): null {
  p.cancel("Password reset cancelled.");
  process.exitCode = 1;
  return null;
}

export async function resetUserPassword(opts: ResetPasswordCommandOptions): Promise<void> {
  const email = opts.email?.trim();
  if (!email) throw new PasswordResetError("--email is required.");
  if (opts.passwordStdin && opts.generate) {
    throw new PasswordResetError("Cannot combine --password-stdin and --generate.");
  }

  let secret: string | null;
  const generated = opts.generate ? generateStrongPassword() : null;
  if (generated !== null) {
    secret = generated;
  } else if (opts.passwordStdin) {
    secret = await readSingleLineStdin(opts.stdinStream ?? process.stdin);
  } else {
    if (!(opts.isTTY ?? process.stdin.isTTY)) {
      throw new PasswordResetError("Interactive mode requires a TTY. Use --password-stdin or --generate.");
    }
    secret = await promptNewPassword();
    if (secret === null) return;
  }
  const newPassword = validateNewPassword(secret);

  const dbUrl = resolveResetDbUrl(opts.config, opts.dbUrl);
  if (!dbUrl) {
    throw new PasswordResetError("Database connection is not configured. Provide --db-url, set DATABASE_URL, or configure paperwork config.json.");
  }

  const db = createDb(dbUrl);
  let result: ResetPasswordDbResult;
  try {
    result = await resetUserPasswordInDb(db, {
      email,
      newPassword,
      keepSessions: opts.keepSessions,
      createCredential: opts.createCredential,
    });
  } catch (err) {
    if (err instanceof PasswordResetError) throw err;
    throw new Error("Failed to reset password due to a database error. Verify database connectivity and permissions.");
  } finally {
    const client = (db as { $client?: { end?: (o?: { timeout?: number }) => Promise<void> } }).$client;
    await client?.end?.({ timeout: 5 }).catch(() => undefined);
  }

  p.log.success(`Password reset for ${pc.cyan(result.email)}.`);
  p.log.message(
    `Credential created: ${result.credentialCreated ? "yes" : "no"}\n` +
      `Revoked sessions: ${result.revokedSessions}\nRevoked reset tokens: ${result.revokedResetTokens}`,
  );
  if (generated !== null) {
    process.stdout.write(`Generated temporary password (shown once): ${generated}\n`);
  }
}
