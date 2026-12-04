import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };
const tempDirs: string[] = [];

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("resolveRustBinary symmetric lookup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    restoreEnv();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves paperwork-* then paperclip-* symmetrically for both input prefixes", async () => {
    delete process.env.PAPERWORK_WORKFLOW_CORE_BIN;
    delete process.env.PAPERCLIP_WORKFLOW_CORE_BIN;

    const fakeCrateDir = `__test-sym-crate-${Date.now()}`;
    const fakeCrateDir2 = `__test-sym-crate-2-${Date.now()}`;
    const expectedPw = path.resolve(
      import.meta.dirname,
      "../../..",
      "crates",
      fakeCrateDir,
      "target",
      "release",
      "paperwork-sym-test",
    );
    const expectedPc = path.resolve(
      import.meta.dirname,
      "../../..",
      "crates",
      fakeCrateDir,
      "target",
      "release",
      "paperclip-sym-test",
    );
    const expectedPw2 = expectedPw.replace(fakeCrateDir, fakeCrateDir2);
    const expectedPc2 = expectedPc.replace(fakeCrateDir, fakeCrateDir2);

    const probed: string[] = [];
    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const existsSync = (p: fs.PathLike) => {
        const s = String(p);
        probed.push(s);
        return s === expectedPc || s === expectedPc2;
      };
      return { ...actual, existsSync, default: { ...actual, existsSync } };
    });

    const { resolveRustBinary } = await import("../services/rust-binary-resolver.js");

    // Input starting with paperwork- checks paperwork-* first, then falls back to paperclip-*
    expect(resolveRustBinary("PAPERWORK_WORKFLOW_CORE_BIN", fakeCrateDir, "paperwork-sym-test")).toBe(expectedPc);
    expect(probed.slice(0, 2)).toEqual([expectedPw, expectedPc]);

    // Input starting with paperclip- checks paperwork-* first, then falls back to paperclip-*
    probed.length = 0;
    expect(resolveRustBinary("PAPERCLIP_WORKFLOW_CORE_BIN", fakeCrateDir2, "paperclip-sym-test")).toBe(expectedPc2);
    expect(probed.slice(0, 2)).toEqual([expectedPw2, expectedPc2]);
    vi.doUnmock("node:fs");
  });

  it("prefers paperwork-* over paperclip-* in the same staged directory for both prefixes", async () => {
    delete process.env.PAPERWORK_SETTLER_BIN;
    delete process.env.PAPERCLIP_SETTLER_BIN;

    const fakeCrateDir = `__test-pw-pref-${Date.now()}`;
    const expectedPw = path.resolve(
      import.meta.dirname,
      "../../..",
      "crates",
      fakeCrateDir,
      "target",
      "release",
      "paperwork-pref-test",
    );
    const expectedPc = path.resolve(
      import.meta.dirname,
      "../../..",
      "crates",
      fakeCrateDir,
      "target",
      "release",
      "paperclip-pref-test",
    );

    vi.doMock("node:fs", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs")>();
      const existsSync = (p: fs.PathLike) => String(p) === expectedPw || String(p) === expectedPc;
      return { ...actual, existsSync, default: { ...actual, existsSync } };
    });

    const { resolveRustBinary } = await import("../services/rust-binary-resolver.js");
    expect(resolveRustBinary("PAPERWORK_SETTLER_BIN", fakeCrateDir, "paperwork-pref-test")).toBe(expectedPw);
    expect(resolveRustBinary("PAPERCLIP_SETTLER_BIN", fakeCrateDir, "paperclip-pref-test")).toBe(expectedPw);
    vi.doUnmock("node:fs");
  });

  it("keeps PAPERWORK_*_BIN > PAPERCLIP_*_BIN precedence for paperwork-* binary names", async () => {
    const dir = makeTempDir("rust-res-");
    const pwBin = path.join(dir, "paperwork-custom");
    const pcBin = path.join(dir, "paperclip-custom");
    process.env.PAPERWORK_SETTLER_BIN = pwBin;
    process.env.PAPERCLIP_SETTLER_BIN = pcBin;

    const { resolveRustBinary } = await import("../services/rust-binary-resolver.js");
    expect(resolveRustBinary("PAPERWORK_SETTLER_BIN", "settler", "paperwork-settler")).toBe(pwBin);

    delete process.env.PAPERWORK_SETTLER_BIN;
    expect(resolveRustBinary("PAPERWORK_SETTLER_BIN", "settler", "paperwork-settler")).toBe(pcBin);
  });
});
