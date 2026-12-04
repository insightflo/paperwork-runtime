import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import { resolvePaperworkEnvKey } from "@paperclipai/shared/env-compat";
import type {
  DiskRetentionPolicyReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolvePaperclipInstanceId, resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { isSessionFileProtected, loadProtectedSessionSet } from "./active-guards.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface SessionLogRetentionOptions {
  dryRun?: boolean;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  instanceRoot?: string;
  roots?: string[];
}

function expandHome(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return path.resolve(homeDir, value.slice(2));
  return path.resolve(value);
}

async function discoverCompanyCodexSessionRoots(instanceRoot: string): Promise<string[]> {
  const companiesDir = path.join(instanceRoot, "companies");
  const entries = await fs.readdir(companiesDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(companiesDir, entry.name, "codex-home", "sessions"));
}

async function resolveSessionLogCandidateRoots(
  includeSharedCli: boolean,
  opts?: SessionLogRetentionOptions,
): Promise<string[]> {
  if (opts?.roots) return opts.roots;
  const env = opts?.env ?? process.env;
  const homeDir = path.resolve(env.HOME?.trim() || os.homedir());
  const envHome = resolvePaperworkEnvKey("PAPERWORK_HOME", "PAPERCLIP_HOME", env).value?.trim();
  const instanceId = resolvePaperworkEnvKey("PAPERWORK_INSTANCE_ID", "PAPERCLIP_INSTANCE_ID", env).value?.trim() || resolvePaperclipInstanceId();
  const instanceRoot = opts?.instanceRoot
    ? path.resolve(opts.instanceRoot)
    : envHome
      ? path.resolve(expandHome(envHome, homeDir), "instances", instanceId)
      : resolvePaperclipInstanceRoot();

  const roots = [
    path.join(instanceRoot, "codex-home", "sessions"),
    ...(await discoverCompanyCodexSessionRoots(instanceRoot)),
    path.join(homeDir, ".pi", "paperclips"),
  ];

  const legacyInstanceRoot = path.resolve(homeDir, ".paperclip", "instances", instanceId);
  if (legacyInstanceRoot !== instanceRoot && !envHome) {
    roots.push(
      path.join(legacyInstanceRoot, "codex-home", "sessions"),
      ...(await discoverCompanyCodexSessionRoots(legacyInstanceRoot)),
    );
  }

  if (includeSharedCli) {
    const codexHome = env.CODEX_HOME?.trim() ? expandHome(env.CODEX_HOME.trim(), homeDir) : path.join(homeDir, ".codex");
    const piAgentDir = env.PI_CODING_AGENT_DIR?.trim()
      ? expandHome(env.PI_CODING_AGENT_DIR.trim(), homeDir)
      : path.join(homeDir, ".pi", "agent");
    roots.push(path.join(codexHome, "sessions"), path.join(piAgentDir, "sessions"));
  }

  return roots;
}

export async function runSessionLogsRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: SessionLogRetentionOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.sessionLogRetentionDays.value;
  if (retentionDays <= 0) {
    return {
      policy: "session_logs",
      dryRun,
      skippedReason: "disabled",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  let protectedSet;
  try {
    protectedSet = await loadProtectedSessionSet(db);
  } catch (err) {
    return {
      policy: "session_logs",
      dryRun,
      skippedReason: "db_guard_failed",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const nowMs = (opts?.now ?? new Date()).getTime();
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
  const candidateRoots = await resolveSessionLogCandidateRoots(policy.includeSharedCliSessions.value, opts);
  const visitedRealRoots = new Set<string>();
  const report: DiskRetentionPolicyReport = {
    policy: "session_logs",
    dryRun,
    candidateFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
    skippedProtected: 0,
    permissionDeniedCount: 0,
    errors: [],
  };

  for (const rawRoot of candidateRoots) {
    let realRoot: string | null = null;
    try {
      realRoot = await resolveAllowlistedRoot(rawRoot);
    } catch (err) {
      recordPolicyFsError(report, err, rawRoot);
      continue;
    }
    if (!realRoot || visitedRealRoots.has(realRoot)) continue;
    visitedRealRoots.add(realRoot);

    const walk = async (dirPath: string): Promise<void> => {
      const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch((err) => {
        recordPolicyFsError(report, err, dirPath);
        return [];
      });
      for (const entry of entries) {
        const entryPath = path.join(dirPath, entry.name);
        let check;
        try {
          check = await assertContainedEntry(realRoot!, entryPath);
        } catch (err) {
          recordPolicyFsError(report, err, entryPath);
          report.skippedProtected += 1;
          continue;
        }
        if (!check.ok) {
          if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
          continue;
        }
        if (check.lstat.isDirectory()) {
          await walk(check.realCandidate);
          continue;
        }
        if (!check.lstat.isFile() || !entry.name.toLowerCase().endsWith(".jsonl")) continue;
        if (check.lstat.mtimeMs >= cutoffMs) continue;
        if (isSessionFileProtected(entryPath, check.realCandidate, protectedSet)) {
          report.skippedProtected += 1;
          continue;
        }
        report.candidateFiles += 1;
        const outcome = await safeUnlinkFile(realRoot!, entryPath, dryRun);
        if (!outcome.ok) {
          if (outcome.reason === "permission_denied" || outcome.reason === "busy_or_locked") {
            recordPolicyFsError(report, outcome.errorCode ?? outcome.reason, entryPath);
          }
          report.skippedProtected += 1;
          continue;
        }
        if (outcome.deleted) report.deletedFiles += 1;
        report.freedBytes += outcome.bytes;
      }
    };

    try {
      await walk(realRoot);
      if (!dryRun) {
        await pruneEmptySubdirs(realRoot, realRoot, false);
      }
    } catch (err) {
      recordPolicyFsError(report, err, realRoot);
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
