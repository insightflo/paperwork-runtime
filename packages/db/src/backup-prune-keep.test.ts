import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneOldBackups } from "./backup-rust-client.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paperwork-backup-prune-keep-"));
  tempDirs.push(dir);
  return dir;
}

function writeDump(dir: string, name: string, bytes: string, ageDays: number): string {
  const fullPath = join(dir, name);
  writeFileSync(fullPath, bytes, "utf8");
  const mtime = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  utimesSync(fullPath, mtime, mtime);
  return fullPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pruneOldBackups minKeep guard", () => {
  it("never deletes the newest valid dump even when older than retentionDays", () => {
    const dir = makeTempDir();
    writeDump(dir, "paperwork-20260101-000000.sql.gz", "oldest", 40);
    writeDump(dir, "paperwork-20260110-000000.sql.gz", "newer", 20);
    const newest = writeDump(dir, "paperwork-20260120-000000.sql.gz", "newest", 10);

    const pruned = pruneOldBackups(dir, 3, "paperwork", 1);

    expect(pruned).toBe(2);
    expect(() => writeFileSync(newest, "check", { flag: "wx" })).toThrow();
  });

  it("does not allow 0-byte files to displace valid minKeep dumps", () => {
    const dir = makeTempDir();
    const valid = writeDump(dir, "paperwork-20260115-000000.sql.gz", "valid-dump", 15);
    writeDump(dir, "paperwork-20260125-000000.sql.gz", "", 5);

    const pruned = pruneOldBackups(dir, 3, "paperwork", 1);

    expect(pruned).toBe(1);
    expect(() => writeFileSync(valid, "check", { flag: "wx" })).toThrow();
  });

  it("keeps up to minKeep=7 valid dumps when dbDumpKeep exceeds retentionDays", () => {
    const dir = makeTempDir();
    for (let i = 1; i <= 9; i += 1) {
      writeDump(dir, `paperwork-2026010${i}-000000.sql.gz`, `dump-${i}`, 12 - i);
    }

    const pruned = pruneOldBackups(dir, 3, "paperwork", 7);
    expect(pruned).toBe(2);
  });
});
