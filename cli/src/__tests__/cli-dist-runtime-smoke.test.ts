import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { describe, expect, it } from "vitest";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const distDir = path.join(cliDir, "dist");

interface CliPackageJson {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const EXPECTED_EXTERNALS = [
  "@clack/prompts",
  "@paperwork/server",
  "commander",
  "dotenv",
  "drizzle-orm",
  "embedded-postgres",
  "picocolors",
];

function readCliPackageJson(): CliPackageJson {
  return JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8")) as CliPackageJson;
}

function declaredNames(pkg: CliPackageJson): Set<string> {
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]);
}

async function loadConfig(): Promise<esbuild.BuildOptions> {
  const url = pathToFileURL(path.join(cliDir, "esbuild.config.mjs")).href;
  return ((await import(url)) as { default: esbuild.BuildOptions }).default;
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

function isBuiltin(specifier: string): boolean {
  const bare = specifier.replace(/^node:/, "");
  return specifier.startsWith("node:") || builtinModules.includes(bare.split("/")[0]!);
}

describe("cli dist standalone runtime", () => {
  it("externalizes exactly the packages declared in cli/package.json", async () => {
    const config = await loadConfig();
    const declared = declaredNames(readCliPackageJson());
    expect(config.external).toEqual(EXPECTED_EXTERNALS);
    for (const name of config.external ?? []) {
      expect(declared.has(name), `${name} must be declared in cli/package.json`).toBe(true);
    }
  });

  it("bundles zod and patched postgres and runs under real Node", async () => {
    const config = await loadConfig();
    const declared = declaredNames(readCliPackageJson());
    mkdirSync(distDir, { recursive: true });
    const tmpPath = path.join(distDir, `.smoke-test-${process.pid}-${Date.now()}.mjs`);
    const tmpHome = mkdtempSync(path.join(os.tmpdir(), "paperwork-cli-smoke-"));
    const env = {
      ...process.env,
      HOME: tmpHome,
      XDG_CONFIG_HOME: tmpHome,
      XDG_DATA_HOME: tmpHome,
      PAPERWORK_HOME: tmpHome,
      PAPERCLIP_HOME: tmpHome,
    };
    const run = (args: string[]) =>
      execFileSync(process.execPath, [tmpPath, ...args], { encoding: "utf8", timeout: 15_000, env });

    try {
      const result = await esbuild.build({
        ...config,
        absWorkingDir: cliDir,
        entryPoints: [path.resolve(cliDir, "src/index.ts")],
        outfile: tmpPath,
        sourcemap: false,
        metafile: true,
      });
      expect(result.warnings).toHaveLength(0);

      const outputs = Object.values(result.metafile.outputs);
      expect(outputs).toHaveLength(1);
      for (const imp of outputs[0]!.imports) {
        if (!imp.external || isBuiltin(imp.path)) continue;
        const name = packageNameOf(imp.path);
        expect(declared.has(name), `external import ${name} must be declared`).toBe(true);
      }

      const inputs = Object.keys(result.metafile.inputs);
      expect(inputs.some((i) => /node_modules\/.*zod/.test(i))).toBe(true);
      expect(inputs.some((i) => /node_modules\/.*postgres.*patch_hash=/.test(i))).toBe(true);

      expect(run(["--help"])).toContain("auth");

      const resetHelp = run(["auth", "reset-password", "--help"]);
      for (const flag of ["--email", "--db-url", "--password-stdin", "--generate", "--keep-sessions", "--create-credential"]) {
        expect(resetHelp).toContain(flag);
      }
      expect(resetHelp).not.toContain("--password ");

      const failed = spawnSync(
        process.execPath,
        [tmpPath, "auth", "reset-password", "--email", "nonexistent@example.com", "--db-url", "postgresql://127.0.0.1:1/x", "--generate"],
        { encoding: "utf8", timeout: 15_000, env },
      );
      const output = `${failed.stdout}${failed.stderr}`;
      expect(failed.status).not.toBe(0);
      expect(output).toContain("Failed to reset password due to a database error");
      expect(output).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(output).not.toContain("Dynamic require");
    } finally {
      rmSync(tmpPath, { force: true });
      rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60_000);
});
