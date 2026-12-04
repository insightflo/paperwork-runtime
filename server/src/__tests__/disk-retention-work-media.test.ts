import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveEffectiveDiskRetentionPolicyFromSettings } from "../services/disk-retention/config.js";
import { runProducedWorkMediaRetention } from "../services/disk-retention/produced-work-media.js";
import { runWorkClonesRetention } from "../services/disk-retention/work-clones.js";
import {
  resetDiskRetentionRunStateForTests,
  runDiskRetentionSweep,
} from "../services/disk-retention/index.js";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeAgedFile(filePath: string, content: string, ageDays: number): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  const mtime = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  await fs.utimes(filePath, mtime, mtime);
}

function makeMockDb(handler: (sqlText: string) => unknown[]) {
  return {
    execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
      const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
      return { rows: handler(sqlText) };
    }),
    select: vi.fn(),
  } as never;
}

afterEach(async () => {
  resetDiskRetentionRunStateForTests();
  while (tempRoots.length > 0) {
    await fs.rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("work_clones retention safety", () => {
  it("prunes aged orphan work-clones while protecting active cwds and persistent workspaces", async () => {
    const instanceRoot = await makeTempDir("pw-workclones-");
    const staleClone = path.join(instanceRoot, "work-clones", "run-stale");
    const activeClone = path.join(instanceRoot, "work-clones", "run-active");
    const persistentProject = path.join(instanceRoot, "projects", "c1", "p1", "repo");
    const persistentAgentWs = path.join(instanceRoot, "workspaces", "agent-1");

    await writeAgedFile(path.join(staleClone, "tmp.txt"), "stale", 10);
    await writeAgedFile(path.join(activeClone, "tmp.txt"), "active", 10);
    await writeAgedFile(path.join(persistentProject, "README.md"), "keep-project", 30);
    await writeAgedFile(path.join(persistentAgentWs, "notes.md"), "keep-agent", 30);

    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await fs.utimes(staleClone, oldTime, oldTime);
    await fs.utimes(activeClone, oldTime, oldTime);

    const db = makeMockDb((sql) => {
      if (sql.includes("FROM workspace_runtime_services")) return [{ execution_workspace_id: null, cwd: activeClone }];
      return [];
    });
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ workCloneRetentionHours: 72 });
    const report = await runWorkClonesRetention(db, policy, { dryRun: false, instanceRoot });

    expect(report.deletedFiles).toBe(1);
    expect(report.skippedProtected).toBe(1);
    await expect(fs.stat(staleClone)).rejects.toThrow();
    await expect(fs.stat(activeClone)).resolves.toBeDefined();
    await expect(fs.stat(path.join(persistentProject, "README.md"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(persistentAgentWs, "notes.md"))).resolves.toBeDefined();
  });
});

describe("produced_work_media permanent deliverable guard", () => {
  it("prunes attempts and step media on expired terminal missions while preserving deliverables and active/unknown missions", async () => {
    const workProductRoot = await makeTempDir("pw-produced-");
    const expiredId = "11111111-1111-1111-1111-111111111111";
    const activeId = "22222222-2222-2222-2222-222222222222";
    const unknownId = "33333333-3333-3333-3333-333333333333";

    const expiredMissionDir = path.join(workProductRoot, "missions", expiredId);
    const attemptMedia = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "attempts", "1", "abc", "frame.png");
    const attemptCopiedJson = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "attempts", "1", "abc", "content.json");
    const stepMedia = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "frames", "render.mp4");
    const registeredPrimaryVideo = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "final-video.mp4");
    const topContentJson = path.join(expiredMissionDir, "content.json");
    const stepContentJson = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "content.json");
    const provenanceJson = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "provenance.json");
    const planQaFile = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "plan-qa", "plan.json");
    const sourcesFile = path.join(expiredMissionDir, "runs", "r1", "steps", "s1", "sources", "cite.md");
    const activeMedia = path.join(workProductRoot, "missions", activeId, "runs", "r1", "steps", "s1", "render.png");
    const unknownMedia = path.join(workProductRoot, "missions", unknownId, "runs", "r1", "steps", "s1", "render.png");

    for (const file of [
      attemptMedia,
      attemptCopiedJson,
      stepMedia,
      registeredPrimaryVideo,
      topContentJson,
      stepContentJson,
      provenanceJson,
      planQaFile,
      sourcesFile,
      activeMedia,
      unknownMedia,
    ]) {
      await writeAgedFile(file, "payload", 20);
    }

    const selectMock = vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ workProductRoot }],
        }),
      }),
    }));

    const db = {
      execute: vi.fn(async (query: { queryChunks?: Array<{ value?: string[] }> }) => {
        const sqlText = (query.queryChunks ?? []).flatMap((c) => c.value ?? []).join(" ");
        if (sqlText.includes("FROM missions m")) {
          return { rows: [{ id: expiredId, company_id: "c1", project_id: null }] };
        }
        if (sqlText.includes("FROM issue_work_products wp")) {
          return {
            rows: [
              {
                mission_id: expiredId,
                is_primary: true,
                type: "artifact",
                meta_path: registeredPrimaryVideo,
                meta_artifact_path: null,
                meta_file_path: null,
              },
            ],
          };
        }
        return { rows: [] };
      }),
      select: selectMock,
    } as never;

    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({ producedWorkMediaRetentionDays: 14 });
    const report = await runProducedWorkMediaRetention(db, policy, { dryRun: false });

    expect(report.deletedFiles).toBe(3);
    await expect(fs.stat(attemptMedia)).rejects.toThrow();
    await expect(fs.stat(attemptCopiedJson)).rejects.toThrow();
    await expect(fs.stat(stepMedia)).rejects.toThrow();
    await expect(fs.stat(registeredPrimaryVideo)).resolves.toBeDefined();
    await expect(fs.stat(topContentJson)).resolves.toBeDefined();
    await expect(fs.stat(stepContentJson)).resolves.toBeDefined();
    await expect(fs.stat(provenanceJson)).resolves.toBeDefined();
    await expect(fs.stat(planQaFile)).resolves.toBeDefined();
    await expect(fs.stat(sourcesFile)).resolves.toBeDefined();
    await expect(fs.stat(activeMedia)).resolves.toBeDefined();
    await expect(fs.stat(unknownMedia)).resolves.toBeDefined();
  });
});

describe("sweep orchestrator", () => {
  it("runs dryRun preview without deleting and skips disabled policies cleanly", async () => {
    const runLogBaseDir = await makeTempDir("pw-sweep-runlogs-");
    const staleLog = path.join(runLogBaseDir, "c1", "a1", "old.ndjson");
    await writeAgedFile(staleLog, "log-data", 20);

    const db = makeMockDb(() => []);
    const policy = resolveEffectiveDiskRetentionPolicyFromSettings({
      sessionLogRetentionDays: 0,
      runLogRetentionDays: 7,
      workCloneRetentionHours: 0,
      producedWorkMediaRetentionDays: 0,
      dbDumpKeep: 0,
    });

    const report = await runDiskRetentionSweep(db, {
      dryRun: true,
      policy,
      policies: ["session_logs", "run_logs"],
      runLogsOpts: { runLogBaseDir },
    });

    expect(report.totals.candidateFiles).toBe(1);
    expect(report.totals.deletedFiles).toBe(0);
    expect(report.policies[0]?.skippedReason).toBe("disabled");
    await expect(fs.stat(staleLog)).resolves.toBeDefined();
  });
});
