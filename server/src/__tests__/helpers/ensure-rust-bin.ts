import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { chmod, copyFile, mkdir, rename } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export interface EnsureRustReleaseBinaryOptions {
  repoRoot: string;
  crateDir: string;
  binaryName: string;
  locked?: boolean;
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCargoBin(): string {
  const fromEnv = process.env.CARGO?.trim();
  if (fromEnv) return fromEnv;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, "cargo");
    if (isExecutableFile(candidate)) return candidate;
  }
  const homeCargo = path.join(homedir(), ".cargo", "bin", "cargo");
  return isExecutableFile(homeCargo) ? homeCargo : "cargo";
}

function spawnCargoBuildAsync(cargoBin: string, args: string[], cwd: string, crateDir: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(cargoBin, args, { cwd, env: process.env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`cargo build failed (${signal ? `signal ${signal}` : `exit ${code}`}) for crates/${crateDir}`));
    });
  });
}

/**
 * Ensures a Rust release binary is built and staged without blocking the Node.js event loop.
 * In CI (CI=true or GITHUB_ACTIONS=true), reuses the pre-staged rust-build artifact immediately.
 * Locally, runs `cargo build --release` asynchronously so Vitest worker RPC heartbeats stay responsive.
 */
export async function ensureRustReleaseBinary(options: EnsureRustReleaseBinaryOptions): Promise<string> {
  const { repoRoot, crateDir, binaryName, locked = false } = options;
  const stagedPath = path.join(repoRoot, "crates", crateDir, "target", "release", binaryName);

  const inCi = process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
  if (inCi && isExecutableFile(stagedPath)) {
    return stagedPath;
  }

  const args = ["build", "--release"];
  if (locked) args.push("--locked");
  args.push("--manifest-path", path.join(repoRoot, "crates", crateDir, "Cargo.toml"));
  await spawnCargoBuildAsync(resolveCargoBin(), args, repoRoot, crateDir);

  const cargoTargetDir = process.env.CARGO_TARGET_DIR?.trim();
  const candidates = [
    cargoTargetDir ? path.join(cargoTargetDir, "release", binaryName) : "",
    path.join(repoRoot, "target", "release", binaryName),
    stagedPath,
  ].filter(Boolean);

  const resolved = candidates.find(isExecutableFile);
  if (!resolved) {
    throw new Error(
      `Expected executable Rust release binary "${binaryName}" in any of: ${candidates.join(", ")}`,
    );
  }

  if (resolved !== stagedPath) {
    // Stage into crates/<crateDir>/target/release so resolveRustBinary() finds it even with CARGO_TARGET_DIR.
    const destDir = path.dirname(stagedPath);
    await mkdir(destDir, { recursive: true });
    const tmpPath = path.join(destDir, `.${binaryName}.tmp.${process.pid}.${Date.now()}`);
    await copyFile(resolved, tmpPath);
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, stagedPath);
    return stagedPath;
  }

  return resolved;
}
