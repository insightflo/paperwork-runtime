import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { resetDiskRetentionRunStateForTests, runDiskRetentionSweep } from "../services/disk-retention/index.js";
import { runServiceLogsRetention } from "../services/disk-retention/service-logs.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeAgedFile(filePath: string, content: string, ageDays: number, anchorNow: Date): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  const mtime = new Date(anchorNow.getTime() - ageDays * 86_400_000);
  await fs.utimes(filePath, mtime, mtime);
}

function makeMockDb(handler: (sqlText: string) => unknown[] = () => []) {
  return {
    execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
      return { rows: handler(sqlText) };
    }),
  } as never;
}

afterEach(async () => {
  resetDiskRetentionRunStateForTests();
  while (tempRoots.length > 0) await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
});

describe("2-stage quarantine and codex config.toml preservation (Defect 8)", () => {
  it("quarantines expired codex-home + preserves config.toml/plugins snapshot, keeps before grace expiry, and purges after grace expiry", async () => {
    const instanceRoot = await makeTempDir("pw-quarantine-");
    const companyId = "company-archived-1";
    const codexHome = path.join(instanceRoot, "companies", companyId, "codex-home");
    const configTomlContent = 'model = "gpt-5.4"\napproval_policy = "never"\n';
    const t0 = new Date("2026-12-04T00:00:00.000Z");
    await writeAgedFile(path.join(codexHome, "config.toml"), configTomlContent, 45, t0);
    await writeAgedFile(path.join(codexHome, "sessions", "old-sess.jsonl"), '{"type":"session"}\n', 45, t0);
    await fs.mkdir(path.join(codexHome, "plugins", "paperclip-plugin"), { recursive: true });
    await fs.writeFile(path.join(codexHome, "plugins", "paperclip-plugin", "manifest.json"), '{"name":"p"}', "utf8");
    const oldMtime = new Date(t0.getTime() - 45 * 86_400_000);
    await fs.utimes(codexHome, oldMtime, oldMtime);

    const db = makeMockDb((q) => (q.includes("FROM companies") ? [{ id: companyId, status: "archived" }] : []));
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({
      agentWorkspaceRetentionDays: 30,
      quarantineGraceDays: 7,
    });

    // Stage 1: initial sweep moves codex-home to quarantine & snapshots config.toml + plugins
    const first = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: t0,
      policy,
      policies: ["agent_workspaces"],
      agentWorkspacesOpts: { instanceRoot },
    });
    expect(first.totals.quarantinedFiles).toBeGreaterThanOrEqual(2);
    expect(first.totals.deletedFiles).toBe(0);
    await expect(fs.stat(codexHome)).rejects.toThrow();

    const dayDir = path.join(instanceRoot, "data", "quarantine", "2026-12-04", "agent_workspaces");
    const qEntries = await fs.readdir(dayDir);
    const payloadName = qEntries.find((name) => !name.endsWith(".quarantine.json"));
    expect(payloadName).toBeDefined();
    await expect(fs.stat(path.join(dayDir, payloadName!, "sessions", "old-sess.jsonl"))).resolves.toBeDefined();

    // Snapshot exists in permanent audit dir
    const snapshotDir = path.join(instanceRoot, "data", "audit", "company-configs", companyId);
    expect(await fs.readFile(path.join(snapshotDir, "config.toml"), "utf8")).toBe(configTomlContent);
    const pluginsManifest = JSON.parse(await fs.readFile(path.join(snapshotDir, "plugins-manifest.json"), "utf8"));
    expect(pluginsManifest.plugins.map((p: { name: string }) => p.name)).toContain("paperclip-plugin");

    // Before grace expiry (+3 days): quarantined entry stays intact
    const beforeExpiry = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 3 * 86_400_000),
      policy,
      policies: ["agent_workspaces"],
      agentWorkspacesOpts: { instanceRoot },
    });
    expect(beforeExpiry.totals.deletedFiles).toBe(0);
    await expect(fs.stat(path.join(dayDir, payloadName!))).resolves.toBeDefined();

    // After grace expiry (+8 days): quarantined entry permanently deleted, snapshot still preserved!
    const afterExpiry = await runDiskRetentionSweep(db, {
      dryRun: false,
      now: new Date(t0.getTime() + 8 * 86_400_000),
      policy,
      policies: ["agent_workspaces"],
      agentWorkspacesOpts: { instanceRoot },
    });
    expect(afterExpiry.totals.deletedFiles).toBeGreaterThanOrEqual(2);
    await expect(fs.stat(path.join(dayDir, payloadName!))).rejects.toThrow();
    expect(await fs.readFile(path.join(snapshotDir, "config.toml"), "utf8")).toBe(configTomlContent);
  });
  it("fails closed on corrupt .quarantine.json and supports quarantineGraceDays=0 direct delete while still preserving config.toml", async () => {
    const instanceRoot = await makeTempDir("pw-quarantine-fc-");
    const companyId = "company-archived-2";
    const codexHome = path.join(instanceRoot, "companies", companyId, "codex-home");
    const now = new Date("2026-12-04T00:00:00.000Z");
    await writeAgedFile(path.join(codexHome, "config.toml"), 'model = "gpt-5.4"\n', 45, now);
    const oldMtime = new Date(now.getTime() - 45 * 86_400_000);
    await fs.utimes(codexHome, oldMtime, oldMtime);

    const corruptItem = path.join(instanceRoot, "data", "quarantine", "2026-11-01", "agent_workspaces", "corrupt-entry");
    await writeAgedFile(path.join(corruptItem, "keep.txt"), "keep", 60, now);
    await fs.writeFile(`${corruptItem}.quarantine.json`, "{invalid-json", "utf8");

    const db = makeMockDb((q) => (q.includes("FROM companies") ? [{ id: companyId, status: "archived" }] : []));
    const res = await runDiskRetentionSweep(db, {
      dryRun: false,
      now,
      policy: resolveEffectiveDiskRetentionPolicyFromSettings({ agentWorkspaceRetentionDays: 30, quarantineGraceDays: 0 }),
      policies: ["agent_workspaces"],
      agentWorkspacesOpts: { instanceRoot },
    });

    expect(res.totals.quarantinedFiles).toBe(0);
    expect(res.totals.deletedFiles).toBe(1);
    await expect(fs.stat(codexHome)).rejects.toThrow();
    await expect(fs.stat(path.join(corruptItem, "keep.txt"))).resolves.toBeDefined();
    expect(await fs.readFile(path.join(instanceRoot, "data", "audit", "company-configs", companyId, "config.toml"), "utf8")).toContain("gpt-5.4");
  });
});

describe("service_log rotation & retention (Defect 5)", () => {
  it("rotates server.log exceeding serviceLogMaxMb, keeps active server.log bounded, and quarantines expired rotated segments", async () => {
    const instanceRoot = await makeTempDir("pw-servicelog-");
    const logsDir = path.join(instanceRoot, "logs");
    await fs.mkdir(logsDir, { recursive: true });
    const activeLog = path.join(logsDir, "server.log");
    await fs.writeFile(activeLog, Buffer.alloc(1024 * 1024 + 4096, "x"));
    const expiredRotated = path.join(logsDir, "server.log.20261101T000000Z.log");
    const now = new Date("2026-12-04T05:00:00.000Z");
    await writeAgedFile(expiredRotated, "old-rotated-log\n", 20, now);

    const db = makeMockDb();
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({
      serviceLogMaxMb: 1,
      serviceLogRetentionDays: 14,
      quarantineGraceDays: 7,
    });
    const report = await runServiceLogsRetention(db, policy, { dryRun: false, now, instanceRoot, logsDir });

    expect(report.candidateFiles).toBeGreaterThanOrEqual(2);
    expect(report.quarantinedFiles).toBe(1);
    const activeStat = await fs.stat(activeLog);
    expect(activeStat.size).toBe(0);
    await expect(fs.stat(path.join(logsDir, "server.log.20261204T050000Z.log"))).resolves.toBeDefined();
    await expect(fs.stat(expiredRotated)).rejects.toThrow();
  });
});
