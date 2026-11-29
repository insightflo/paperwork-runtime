import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { createHermitGateService } from "../services/hermit-gate.js";
import { searchMissionScope } from "../services/mission-search.js";
import { opsConsoleTelemetryService } from "../services/ops-console-telemetry.js";
import type { RuntimeSearchPathPermissions } from "../services/runtime-search-path-permissions.js";

const db = {} as unknown as Db;
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function permissionsFor(outputDirectory: string | null): RuntimeSearchPathPermissions {
  return {
    version: 1,
    workingDirectory: "/repo",
    outputDirectory,
    dependencyFiles: [],
    dependencyDirectories: [],
    allowedSearchScopes: ["workProduct", "missionOutput"],
    broadScanRepoAllowed: false,
    broadSearchOverride: null,
    qaType: null,
    qaInputScope: null,
  };
}

describe("perf file-io optimization", () => {
  it("missionOutput discovery preserves file filtering without a synchronous directory read", async () => {
    const outputDirectory = await tempDir("perf-mission-output-");
    await writeFile(path.join(outputDirectory, "evidence.json"), "{}");
    await writeFile(path.join(outputDirectory, "notes.txt"), "notes");
    await mkdir(path.join(outputDirectory, "nested"));

    const result = await searchMissionScope(
      db,
      "missionOutput",
      "evidence",
      10,
      "run-1",
      permissionsFor(outputDirectory),
    );

    expect(result).toEqual({
      scope: "missionOutput",
      directory: outputDirectory,
      files: [path.join(outputDirectory, "evidence.json")],
    });
  });

  it("missionOutput discovery still returns empty files for a missing directory", async () => {
    const outputDirectory = path.join(await tempDir("perf-mission-missing-"), "absent");
    const result = await searchMissionScope(db, "missionOutput", "", 10, "run-1", permissionsFor(outputDirectory));
    expect(result).toEqual({ scope: "missionOutput", directory: outputDirectory, files: [] });
  });

  it("ops-console resource snapshots keep threshold defaults and persisted overrides", async () => {
    const stateDir = await tempDir("perf-ops-thresholds-");
    const gate = createHermitGateService({ stateDir });
    const telemetry = opsConsoleTelemetryService(db, gate);

    const initial = await telemetry.getResourceSnapshot("co-perf");
    expect(initial.thresholds).toEqual({ cpuPct: 85, memPct: 85, diskPct: 90 });

    const saved = await telemetry.updateThresholds("co-perf", { cpuPct: 5, memPct: 150, diskPct: 42.6 });
    expect(saved).toEqual({ cpuPct: 10, memPct: 99, diskPct: 43 });

    const snapshot = await telemetry.getResourceSnapshot("co-perf");
    expect(snapshot.thresholds).toEqual(saved);
    expect(snapshot.diskTotalBytes === null || snapshot.diskTotalBytes > 0).toBe(true);
  });

  it("hot-path services avoid synchronous filesystem APIs", async () => {
    const sources = ["../services/mission-search.ts", "../services/ops-console-telemetry.ts"];
    for (const relative of sources) {
      const source = await readFile(new URL(relative, import.meta.url), "utf8");
      expect(source).not.toMatch(/\b(?:readFileSync|writeFileSync|existsSync|readdirSync|statSync|statfsSync|mkdirSync|renameSync)\s*\(/);
    }
  });
});
