import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolvePaperclipHomeDir } from "../config/home.js";
import type { CheckResult } from "./index.js";
import { checkNodeRuntimeVersion } from "./node-version-check.js";

export const MIN_PNPM_MAJOR = 9;
export const MIN_PNPM_MINOR = 15;
export const WARN_FREE_DISK_BYTES = 512 * 1024 * 1024;
export const FAIL_FREE_DISK_BYTES = 100 * 1024 * 1024;

export interface HostRuntimeInspection {
  nodeOk: boolean;
  nodeVersion: string;
  pnpmVersion: string | null;
  pnpmOk: boolean;
  dataDir: string;
  dataDirWritable: boolean;
  freeDiskBytes: number | null;
}

export function isPnpmVersionSupported(versionStr: string | null): boolean {
  if (!versionStr) return false;
  const m = /^(\d+)\.(\d+)/.exec(versionStr.trim());
  if (!m) return false;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  return major > MIN_PNPM_MAJOR || (major === MIN_PNPM_MAJOR && minor >= MIN_PNPM_MINOR);
}

function detectPnpmVersion(): string | null {
  const res = spawnSync("pnpm", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  return !res.error && res.status === 0 && res.stdout.trim() ? res.stdout.trim() : null;
}

function findExistingAncestor(targetPath: string): string {
  let current = path.resolve(targetPath);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function checkDirectoryWritable(targetPath: string): boolean {
  try {
    fs.accessSync(findExistingAncestor(targetPath), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function detectFreeDiskBytes(targetPath: string): number | null {
  const probe = findExistingAncestor(targetPath);
  if (typeof fs.statfsSync === "function") {
    try {
      const stat = fs.statfsSync(probe);
      return Number(stat.bavail) * Number(stat.bsize);
    } catch {
      // fall back to df below
    }
  }
  const df = spawnSync("df", ["-k", probe], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  if (df.error || df.status !== 0) return null;
  const cols = df.stdout.trim().split("\n").at(-1)?.trim().split(/\s+/);
  const availKb = cols && cols.length >= 4 ? Number.parseInt(cols[3], 10) : Number.NaN;
  return Number.isFinite(availKb) ? availKb * 1024 : null;
}

const formatGiB = (bytes: number): string => `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;

export function inspectHostRuntime(options?: {
  nodeVersion?: string;
  targetDir?: string;
  pnpmVersion?: string | null;
  freeDiskBytes?: number | null;
}): HostRuntimeInspection {
  const nodeOutcome = checkNodeRuntimeVersion(options?.nodeVersion);
  const dataDir = path.resolve(options?.targetDir ?? resolvePaperclipHomeDir());
  const pnpmVersion = options && "pnpmVersion" in options ? (options.pnpmVersion ?? null) : detectPnpmVersion();
  const freeDiskBytes =
    options && "freeDiskBytes" in options ? (options.freeDiskBytes ?? null) : detectFreeDiskBytes(dataDir);

  return {
    nodeOk: nodeOutcome.ok,
    nodeVersion: nodeOutcome.current,
    pnpmVersion,
    pnpmOk: isPnpmVersionSupported(pnpmVersion),
    dataDir,
    dataDirWritable: checkDirectoryWritable(dataDir),
    freeDiskBytes,
  };
}

export function hostRuntimeCheck(configPath?: string): CheckResult {
  const targetDir = configPath ? path.dirname(path.resolve(configPath)) : resolvePaperclipHomeDir();
  const info = inspectHostRuntime({ targetDir });
  const failures: string[] = [];
  const warnings: string[] = [];
  const hints: string[] = [];

  if (!info.nodeOk) {
    failures.push(`Node v${info.nodeVersion} (<24)`);
    hints.push("Switch to Node 24.x via `nvm install 24 && nvm use 24`");
  }
  if (!info.dataDirWritable) {
    failures.push(`data dir not writable (${info.dataDir})`);
    hints.push(`Ensure write permissions on ${info.dataDir} or pass --data-dir <writable-path>`);
  }
  if (info.freeDiskBytes !== null && info.freeDiskBytes < FAIL_FREE_DISK_BYTES) {
    failures.push(`critical low disk (${formatGiB(info.freeDiskBytes)} free)`);
    hints.push("Free up at least 512 MB of disk space before running Paperwork");
  } else if (info.freeDiskBytes !== null && info.freeDiskBytes < WARN_FREE_DISK_BYTES) {
    warnings.push(`low disk (${formatGiB(info.freeDiskBytes)} free)`);
    hints.push("Free up disk space (recommended >=512 MB free)");
  }
  if (!info.pnpmOk) {
    warnings.push(info.pnpmVersion ? `pnpm ${info.pnpmVersion} (<9.15)` : "pnpm not found");
    hints.push("Install or upgrade pnpm >=9.15 (`corepack enable && corepack prepare pnpm@9.15.4 --activate`)");
  }

  const diskLabel = info.freeDiskBytes === null ? "disk n/a" : `${formatGiB(info.freeDiskBytes)} free`;
  const summary = `Node v${info.nodeVersion}, pnpm ${info.pnpmVersion ?? "missing"}, data dir ${info.dataDirWritable ? "writable" : "read-only"}, ${diskLabel}`;

  if (failures.length > 0) {
    return { name: "Host runtime", status: "fail", message: `${summary} — ${failures.join("; ")}`, canRepair: false, repairHint: hints.join("; ") };
  }
  if (warnings.length > 0) {
    return { name: "Host runtime", status: "warn", message: `${summary} — ${warnings.join("; ")}`, canRepair: false, repairHint: hints.join("; ") };
  }
  return { name: "Host runtime", status: "pass", message: summary };
}
