import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PasswordResetError,
  generateStrongPassword,
  hashCredentialPassword,
  resetUserPassword,
  resolveResetDbUrl,
  validateNewPassword,
  verifyCredentialPassword,
} from "../commands/auth-reset-password.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MISSING_CONFIG = path.join(cliDir, "does-not-exist", "config.json");

async function* lines(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part, "utf8");
}

describe("validateNewPassword", () => {
  it("rejects empty, too short, too long and NUL input", () => {
    for (const bad of ["", "a".repeat(9), "a".repeat(129), `${"a".repeat(10)}\0`]) {
      expect(() => validateNewPassword(bad)).toThrow(PasswordResetError);
    }
  });

  it("accepts boundaries and preserves whitespace verbatim", () => {
    expect(validateNewPassword("a".repeat(10))).toBe("a".repeat(10));
    expect(validateNewPassword("b".repeat(128))).toBe("b".repeat(128));
    expect(validateNewPassword("  pass word 12  ")).toBe("  pass word 12  ");
  });

  it("uses the PasswordResetError name", () => {
    expect(new PasswordResetError("x").name).toBe("PasswordResetError");
  });
});

describe("credential hashing", () => {
  it("round-trips ASCII, spaces, NFKC-equivalent and Korean passwords", async () => {
    const samples = ["correct horse battery", "  spaced out pass  ", "ｆｕｌｌｗｉｄｔｈ12345", "비밀번호는열글자이상입니다"];
    for (const password of samples) {
      const hash = await hashCredentialPassword(password);
      expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
      expect(hash).toHaveLength(161);
      expect(await verifyCredentialPassword(password, hash)).toBe(true);
      expect(await verifyCredentialPassword(`${password}x`, hash)).toBe(false);
    }
  });

  it("treats composed and decomposed Unicode as equal after NFKC", async () => {
    const hash = await hashCredentialPassword("caf\u00e9-password");
    expect(await verifyCredentialPassword("cafe\u0301-password", hash)).toBe(true);
    const fullwidth = await hashCredentialPassword("ｐａｓｓｗｏｒｄ１２３");
    expect(await verifyCredentialPassword("password123", fullwidth)).toBe(true);
  });

  it("rejects malformed stored hashes", async () => {
    const key = "a".repeat(128);
    const bad = [
      "",
      "nocolon",
      `abcd:${key}:extra`,
      `abc:${key}`,
      `zzzz:${key}`,
      `:${key}`,
      `abcd:${"a".repeat(127)}`,
      `abcd:${"g".repeat(128)}`,
    ];
    for (const stored of bad) {
      expect(await verifyCredentialPassword("whatever-password", stored)).toBe(false);
    }
  });

  it("accepts tolerant even-length hex salts that are not 32 chars", async () => {
    const { scryptSync } = await import("node:crypto");
    const salt = "deadbeef";
    const key = scryptSync("tolerant-password".normalize("NFKC"), salt, 64, {
      N: 16384,
      r: 16,
      p: 1,
      maxmem: 128 * 16384 * 16 * 2,
    }).toString("hex");
    expect(await verifyCredentialPassword("tolerant-password", `${salt}:${key}`)).toBe(true);
  });
});

describe("generateStrongPassword", () => {
  it("returns distinct 24-char base64url values that pass validation", () => {
    const a = generateStrongPassword();
    const b = generateStrongPassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(validateNewPassword(a)).toBe(a);
    expect(a).not.toBe(b);
  });
});

describe("resolveResetDbUrl", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it("prefers the explicit url and never needs a config file", () => {
    process.env.DATABASE_URL = "postgres://env/db";
    expect(resolveResetDbUrl(MISSING_CONFIG, "  postgres://explicit/db  ")).toBe("postgres://explicit/db");
  });

  it("falls back to DATABASE_URL without reading config", () => {
    process.env.DATABASE_URL = " postgres://env/db ";
    expect(resolveResetDbUrl(MISSING_CONFIG)).toBe("postgres://env/db");
    expect(resolveResetDbUrl(MISSING_CONFIG, "   ")).toBe("postgres://env/db");
  });

  it("returns null cleanly when nothing is configured", () => {
    expect(resolveResetDbUrl(MISSING_CONFIG)).toBeNull();
  });
});

describe("resetUserPassword guards (fail before DB access)", () => {
  it("rejects a missing email", async () => {
    await expect(resetUserPassword({ email: "  ", generate: true })).rejects.toThrow(PasswordResetError);
  });

  it("rejects combining --password-stdin and --generate", async () => {
    await expect(
      resetUserPassword({ email: "a@b.co", passwordStdin: true, generate: true, stdinStream: lines("x") }),
    ).rejects.toThrow("Cannot combine --password-stdin and --generate.");
  });

  it("fails closed in interactive mode without a TTY", async () => {
    await expect(resetUserPassword({ email: "a@b.co", isTTY: false })).rejects.toThrow(
      "Interactive mode requires a TTY. Use --password-stdin or --generate.",
    );
  });

  it("rejects multi-line or too-short stdin input", async () => {
    await expect(
      resetUserPassword({ email: "a@b.co", passwordStdin: true, stdinStream: lines("first-pass-123\nsecond\n") }),
    ).rejects.toThrow("single line");
    await expect(
      resetUserPassword({ email: "a@b.co", passwordStdin: true, stdinStream: lines("short\n") }),
    ).rejects.toThrow(PasswordResetError);
  });
});

describe("auth reset-password CLI wiring", () => {
  it("registers the subcommand without a --password option", () => {
    const run = spawnSync(
      path.join(cliDir, "node_modules/.bin/tsx"),
      ["src/index.ts", "auth", "reset-password", "--help"],
      { cwd: cliDir, encoding: "utf8", timeout: 60_000 },
    );
    expect(run.status).toBe(0);
    for (const flag of ["--email <email>", "--password-stdin", "--generate", "--keep-sessions", "--create-credential", "--db-url <url>"]) {
      expect(run.stdout).toContain(flag);
    }
    expect(run.stdout).not.toMatch(/--password </);
  }, 70_000);
});
