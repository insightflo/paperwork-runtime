import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperwork/db";
import { isPluginPackageName, pluginLoader } from "../services/plugin-loader.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(actual.readFile),
  };
});

const mockRegistry = vi.hoisted(() => ({
  install: vi.fn(),
  listInstalled: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    child: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

const tempDirs: string[] = [];
const probeKeys: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mockRegistry.install.mockResolvedValue(undefined);
  mockRegistry.listInstalled.mockResolvedValue([]);
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  for (const key of probeKeys.splice(0)) {
    delete (globalThis as Record<string, unknown>)[key];
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface PluginPackageOptions {
  rootDir: string;
  packageName: string;
  pluginId: string;
  modulePrefix?: string;
  packageMeta?: Record<string, unknown>;
  manifestFile?: string;
}

async function writePluginPackage(options: PluginPackageOptions): Promise<string> {
  const packagePath = path.join(options.rootDir, ...options.packageName.split("/"));
  const manifestFile = options.manifestFile ?? "dist/manifest.js";
  await mkdir(path.join(packagePath, path.dirname(manifestFile)), { recursive: true });
  await writeFile(
    path.join(packagePath, "package.json"),
    JSON.stringify({
      name: options.packageName,
      version: "1.0.0",
      type: "module",
      ...(options.packageMeta ?? { paperclipPlugin: { manifest: `./${manifestFile}` } }),
    }),
    "utf8",
  );

  const manifest = {
    id: options.pluginId,
    apiVersion: 1,
    version: "1.0.0",
    displayName: options.pluginId,
    description: "Performance test plugin",
    author: "papercompany",
    categories: ["automation"],
    capabilities: ["plugin.state.read"],
    entrypoints: { worker: "dist/worker.js" },
  };
  await writeFile(
    path.join(packagePath, manifestFile),
    `${options.modulePrefix ?? ""}\nexport default ${JSON.stringify(manifest, null, 2)};\n`,
    "utf8",
  );
  return packagePath;
}

function createProbeState() {
  let resolveNpmStarted!: () => void;
  const npmStarted = new Promise<void>((resolve) => {
    resolveNpmStarted = resolve;
  });
  return {
    events: [] as string[],
    npmStarted,
    resolveNpmStarted,
  };
}

function createLoader(localPluginDir: string) {
  return pluginLoader({} as Db, {
    localPluginDir,
    enableLocalFilesystem: true,
    enableNpmDiscovery: true,
  });
}

describe("perf plugin loader optimization", () => {
  it("overlaps independent local and npm discovery scans while preserving result order", async () => {
    const probeKey = `__perfPluginLoaderProbe_${randomUUID()}`;
    probeKeys.push(probeKey);
    const probe = createProbeState();
    (globalThis as Record<string, unknown>)[probeKey] = probe;

    const localDir = await tempDir("perf-plugin-local-");
    const npmDir = await tempDir("perf-plugin-npm-");
    const key = JSON.stringify(probeKey);

    await writePluginPackage({
      rootDir: localDir,
      packageName: "paperclip-plugin-local-slow",
      pluginId: "perf.local",
      modulePrefix: `const probe = globalThis[${key}];
probe.events.push("local:start");
const sawNpm = await Promise.race([
  probe.npmStarted.then(() => true),
  new Promise((resolve) => setTimeout(() => resolve(false), 200)),
]);
probe.events.push(sawNpm ? "local:saw-npm" : "local:missed-npm");`,
    });
    await writePluginPackage({
      rootDir: npmDir,
      packageName: "paperclip-plugin-npm-slow",
      pluginId: "perf.npm",
      modulePrefix: `const probe = globalThis[${key}];
probe.events.push("npm:start");
probe.resolveNpmStarted();
probe.events.push("npm:end");`,
    });

    const result = await createLoader(localDir).discoverAll([npmDir]);

    expect(result.errors).toEqual([]);
    expect(result.sources).toEqual(["local-filesystem", "npm"]);
    expect(result.discovered.map((plugin) => plugin.manifest?.id)).toEqual(["perf.local", "perf.npm"]);
    expect(probe.events).toContain("local:saw-npm");
    expect(probe.events).not.toContain("local:missed-npm");
  });

  it("keeps local precedence when npm discovery sees the same package path", async () => {
    const localDir = await tempDir("perf-plugin-dedupe-");
    await writePluginPackage({
      rootDir: localDir,
      packageName: "paperclip-plugin-shared",
      pluginId: "perf.shared",
    });

    const result = await createLoader(localDir).discoverAll([localDir]);

    expect(result.errors).toEqual([]);
    expect(result.discovered).toHaveLength(1);
    expect(result.discovered[0]).toMatchObject({
      packageName: "paperclip-plugin-shared",
      source: "local-filesystem",
    });
  });

  it("reuses the first package.json read during local install validation", async () => {
    const localDir = await tempDir("perf-plugin-install-");
    const packagePath = await writePluginPackage({
      rootDir: localDir,
      packageName: "paperclip-plugin-install-read",
      pluginId: "perf.install-read",
    });
    const packageJsonPath = path.join(packagePath, "package.json");
    const readFileMock = vi.mocked(readFile);
    const existsSyncMock = vi.mocked(existsSync);
    readFileMock.mockClear();
    existsSyncMock.mockClear();

    await createLoader(localDir).installPlugin({ localPath: packagePath });

    expect(mockRegistry.install).toHaveBeenCalledTimes(1);
    const packageJsonReads = readFileMock.mock.calls.filter(([file]) => String(file) === packageJsonPath);
    expect(packageJsonReads).toHaveLength(1);
    expect(existsSyncMock.mock.calls.some(([file]) => String(file) === packageJsonPath)).toBe(false);
  });

  it("loads manifests via paperworkPlugin and legacy paperclipPlugin with paperworkPlugin precedence", async () => {
    const dir = await tempDir("dual-plugin-meta-");
    const loader = createLoader(dir);

    const paperworkPkg = await writePluginPackage({
      rootDir: dir,
      packageName: "custom-paperwork-meta",
      pluginId: "dual.paperwork",
      packageMeta: { paperworkPlugin: { manifest: "./dist/manifest.js" } },
    });
    const legacyPkg = await writePluginPackage({
      rootDir: dir,
      packageName: "custom-legacy-meta",
      pluginId: "dual.legacy",
      packageMeta: { paperclipPlugin: { manifest: "./dist/manifest.js" } },
    });
    const dualPkg = await writePluginPackage({
      rootDir: dir,
      packageName: "custom-precedence-meta",
      pluginId: "dual.winner",
      manifestFile: "dist/paperwork-manifest.js",
      packageMeta: {
        paperworkPlugin: { manifest: "./dist/paperwork-manifest.js" },
        paperclipPlugin: { manifest: "./dist/legacy-manifest.js" },
      },
    });
    await writeFile(
      path.join(dualPkg, "dist", "legacy-manifest.js"),
      `export default { id: "dual.legacy-loser", apiVersion: 1, version: "1.0.0", displayName: "loser", description: "loser", author: "papercompany", categories: [], capabilities: [], entrypoints: { worker: "dist/worker.js" } };\n`,
      "utf8",
    );

    expect((await loader.loadManifest(paperworkPkg))?.id).toBe("dual.paperwork");
    expect((await loader.loadManifest(legacyPkg))?.id).toBe("dual.legacy");
    expect((await loader.loadManifest(dualPkg))?.id).toBe("dual.winner");
  });

  it("accepts paperwork-plugin-*, paperclip-plugin-*, and @scope/plugin-* package names", () => {
    expect(isPluginPackageName("paperwork-plugin-foo")).toBe(true);
    expect(isPluginPackageName("paperclip-plugin-foo")).toBe(true);
    expect(isPluginPackageName("@insightflo/plugin-foo")).toBe(true);
    expect(isPluginPackageName("unrelated-package")).toBe(false);
  });
});
