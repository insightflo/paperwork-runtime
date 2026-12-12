import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authAccounts, authSessions, authUsers, authVerifications, createDb } from "@paperwork/db";
import {
  PasswordResetError,
  hashCredentialPassword,
  resetUserPassword,
  resetUserPasswordInDb,
  verifyCredentialPassword,
} from "../../../cli/src/commands/auth-reset-password.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping cli reset-password DB tests: ${support.reason ?? "unsupported environment"}`);
}

const SAMPLES = ["correct horse battery", "  spaced out pass  ", "ｆｕｌｌｗｉｄｔｈ12345", "비밀번호는열글자이상입니다"];

async function* stdin(text: string) {
  yield Buffer.from(text, "utf8");
}

describe("better-auth crypto compatibility", () => {
  it("CLI hashes verify with better-auth", async () => {
    for (const password of SAMPLES) {
      const hash = await hashCredentialPassword(password);
      expect(await verifyPassword({ hash, password })).toBe(true);
      expect(await verifyPassword({ hash, password: `${password}!` })).toBe(false);
    }
  });

  it("better-auth hashes verify with the CLI", async () => {
    for (const password of SAMPLES) {
      const hash = await hashPassword(password);
      expect(await verifyCredentialPassword(password, hash)).toBe(true);
      expect(await verifyCredentialPassword(`${password}!`, hash)).toBe(false);
    }
  });
});

describeDb("resetUserPasswordInDb (embedded PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperwork-cli-reset-pw-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(authVerifications);
    await db.delete(authSessions);
    await db.delete(authAccounts);
    await db.delete(authUsers);
  });

  async function seedUser(email: string, opts: { credential?: boolean; password?: string } = {}) {
    const id = randomUUID();
    const now = new Date();
    await db.insert(authUsers).values({ id, name: "Test", email, createdAt: now, updatedAt: now });
    if (opts.credential !== false) {
      await db.insert(authAccounts).values({
        id: randomUUID(), accountId: id, providerId: "credential", userId: id,
        password: await hashPassword(opts.password ?? "old-password-123"), createdAt: now, updatedAt: now,
      });
    }
    return id;
  }

  async function seedSession(userId: string) {
    const now = new Date();
    await db.insert(authSessions).values({
      id: randomUUID(), userId, token: randomUUID(), expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now, updatedAt: now,
    });
  }

  async function seedVerification(identifier: string, value: string) {
    await db.insert(authVerifications).values({
      id: randomUUID(), identifier, value, expiresAt: new Date(Date.now() + 3_600_000),
    });
  }

  async function credentialHash(userId: string) {
    const rows = await db.select().from(authAccounts).where(eq(authAccounts.userId, userId));
    return rows.find((row) => row.providerId === "credential")?.password ?? null;
  }

  it("resets the hash, revokes sessions and reset tokens, and leaves others untouched", async () => {
    const userId = await seedUser("Op@Example.com");
    const otherId = await seedUser("other@example.com");
    await seedSession(userId);
    await seedSession(userId);
    await seedSession(otherId);
    await seedVerification("reset-password:tok-1", userId);
    await seedVerification("reset-password:tok-2", otherId);
    await seedVerification("email-verification:tok-3", userId);

    const result = await resetUserPasswordInDb(db, { email: "  op@EXAMPLE.com ", newPassword: "brand new password" });

    expect(result).toMatchObject({ userId, credentialCreated: false, revokedSessions: 2, revokedResetTokens: 1 });
    const hash = await credentialHash(userId);
    expect(await verifyPassword({ hash: hash!, password: "brand new password" })).toBe(true);
    expect(await verifyPassword({ hash: hash!, password: "old-password-123" })).toBe(false);
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, otherId))).toHaveLength(1);
    const remaining = (await db.select().from(authVerifications)).map((row) => row.identifier).sort();
    expect(remaining).toEqual(["email-verification:tok-3", "reset-password:tok-2"]);
  });

  it("keepSessions preserves sessions but still deletes pending reset tokens", async () => {
    const userId = await seedUser("keep@example.com");
    await seedSession(userId);
    await seedVerification("reset-password:tok", userId);

    const result = await resetUserPasswordInDb(db, { email: "keep@example.com", newPassword: "another password", keepSessions: true });

    expect(result).toMatchObject({ revokedSessions: 0, revokedResetTokens: 1 });
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, userId))).toHaveLength(1);
    expect(await db.select().from(authVerifications)).toHaveLength(0);
  });

  it("fails closed without a credential row unless createCredential is set", async () => {
    const userId = await seedUser("social@example.com", { credential: false });
    await seedSession(userId);
    await seedVerification("reset-password:tok", userId);

    await expect(
      resetUserPasswordInDb(db, { email: "social@example.com", newPassword: "valid password 1" }),
    ).rejects.toThrow("--create-credential");
    expect(await credentialHash(userId)).toBeNull();
    expect(await db.select().from(authSessions)).toHaveLength(1);
    expect(await db.select().from(authVerifications)).toHaveLength(1);

    const result = await resetUserPasswordInDb(db, {
      email: "social@example.com", newPassword: "valid password 1", createCredential: true,
    });
    expect(result.credentialCreated).toBe(true);
    expect(await verifyPassword({ hash: (await credentialHash(userId))!, password: "valid password 1" })).toBe(true);
  });

  it("fails closed for a missing user or duplicate case-insensitive emails", async () => {
    await expect(
      resetUserPasswordInDb(db, { email: "nobody@example.com", newPassword: "valid password 1" }),
    ).rejects.toThrow("User not found");

    const a = await seedUser("dup@example.com", { password: "dup-old-password-a" });
    const b = await seedUser("DUP@example.com", { password: "dup-old-password-b" });
    await expect(
      resetUserPasswordInDb(db, { email: "dup@example.com", newPassword: "valid password 1" }),
    ).rejects.toThrow("Multiple user accounts");
    expect(await verifyPassword({ hash: (await credentialHash(a))!, password: "dup-old-password-a" })).toBe(true);
    expect(await verifyPassword({ hash: (await credentialHash(b))!, password: "dup-old-password-b" })).toBe(true);
  });

  it("resetUserPassword works end to end with --db-url, a missing config path and stdin", async () => {
    const userId = await seedUser("e2e@example.com");
    await resetUserPassword({
      email: "e2e@example.com", dbUrl: tempDb!.connectionString, config: "/nonexistent/paperwork/config.json",
      passwordStdin: true, stdinStream: stdin("stdin new password\n"),
    });
    expect(await verifyPassword({ hash: (await credentialHash(userId))!, password: "stdin new password" })).toBe(true);
  });

  it("resetUserPassword --generate prints the generated value once and stores a valid hash", async () => {
    const userId = await seedUser("gen@example.com");
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await resetUserPassword({ email: "gen@example.com", dbUrl: tempDb!.connectionString, generate: true });
    } finally {
      process.stdout.write = original;
    }
    const line = writes.find((text) => text.includes("Generated temporary password"));
    const generated = line?.trim().split(": ").pop() ?? "";
    expect(generated).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(await verifyPassword({ hash: (await credentialHash(userId))!, password: generated })).toBe(true);
  });

  it("sanitizes database failures", async () => {
    const failure = resetUserPassword({
      email: "x@example.com", dbUrl: "postgres://u:secret-pw@127.0.0.1:1/none", generate: true,
    });
    await expect(failure).rejects.toThrow("Failed to reset password due to a database error");
    await expect(failure).rejects.not.toThrow(PasswordResetError);
  }, 30_000);
});
