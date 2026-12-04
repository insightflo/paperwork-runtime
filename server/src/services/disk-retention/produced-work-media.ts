import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "@paperclipai/db";
import type {
  DiskRetentionPolicyReport,
  EffectiveDiskRetentionPolicy,
} from "@paperclipai/shared/types/disk-retention";
import { resolveCompanyWorkProductRoot } from "../work-products/output-paths.js";
import { loadTerminalExpiredMissions, type TerminalExpiredMissionRecord } from "./active-guards.js";
import { emitPolicyErrorSummaryWarning, recordPolicyFsError } from "./error-telemetry.js";
import { assertContainedEntry, pruneEmptySubdirs, resolveAllowlistedRoot, safeUnlinkFile } from "./path-guard.js";

export interface ProducedWorkMediaOptions {
  dryRun?: boolean;
  now?: Date;
}

const PERMANENT_FILENAMES = new Set([
  "content.json",
  "provenance.json",
  "sources.json",
  "citations.json",
  "references.json",
  "manifest.json",
  "metadata.json",
  "plan.json",
  "judgment-result.json",
  "html-preflight-result.json",
  "imagegen_result.json",
]);

const PROTECTED_DIRS = new Set([
  "plan-qa",
  "sources",
  "source",
  "citations",
  "references",
  "final",
  "deliverables",
  "published",
]);

const PROTECTED_EXTENSIONS = new Set([
  ".json", ".jsonl", ".md", ".markdown", ".html", ".htm",
  ".txt", ".csv", ".tsv", ".xml", ".yaml", ".yml",
  ".pdf", ".docx", ".pptx", ".xlsx", ".svg",
]);

const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif", ".heic",
  ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v",
  ".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac",
]);

const PRIMARY_DELIVERABLE_TYPES = new Set(["document", "artifact", "report", "publication"]);

function isInsideAttemptsTree(relFromStep: string): boolean {
  const parts = relFromStep.split(path.sep).filter(Boolean);
  return parts[0] === "attempts" && parts.length >= 4;
}

function isProtectedRegisteredProduct(
  realCandidate: string,
  mission: TerminalExpiredMissionRecord,
  inAttempts: boolean,
): boolean {
  const reg = mission.registeredPaths.get(path.resolve(realCandidate));
  if (!reg) return false;
  if (inAttempts) return true;
  if (reg.isPrimary && PRIMARY_DELIVERABLE_TYPES.has(reg.type)) return true;
  const ext = path.extname(realCandidate).toLowerCase();
  return !MEDIA_EXTENSIONS.has(ext);
}

async function sweepMissionDir(
  missionDir: string,
  mission: TerminalExpiredMissionRecord,
  dryRun: boolean,
  report: DiskRetentionPolicyReport,
): Promise<void> {
  const realMissionDir = await resolveAllowlistedRoot(missionDir);
  if (!realMissionDir) return;
  const runsDir = path.join(realMissionDir, "runs");
  const runsCheck = await assertContainedEntry(realMissionDir, runsDir);
  if (!runsCheck.ok || !runsCheck.lstat.isDirectory()) return;

  const runEntries = await fs.readdir(runsCheck.realCandidate, { withFileTypes: true }).catch(() => []);
  for (const runEntry of runEntries) {
    const runPath = path.join(runsCheck.realCandidate, runEntry.name);
    const runCheck = await assertContainedEntry(realMissionDir, runPath);
    if (!runCheck.ok || !runCheck.lstat.isDirectory()) continue;
    const stepsPath = path.join(runCheck.realCandidate, "steps");
    const stepsCheck = await assertContainedEntry(realMissionDir, stepsPath);
    if (!stepsCheck.ok || !stepsCheck.lstat.isDirectory()) continue;
    const stepEntries = await fs.readdir(stepsCheck.realCandidate, { withFileTypes: true }).catch(() => []);
    for (const stepEntry of stepEntries) {
      const stepPath = path.join(stepsCheck.realCandidate, stepEntry.name);
      const stepCheck = await assertContainedEntry(realMissionDir, stepPath);
      if (!stepCheck.ok || !stepCheck.lstat.isDirectory()) continue;
      await sweepStepDir(realMissionDir, stepCheck.realCandidate, mission, dryRun, report);
    }
  }
  if (!dryRun) {
    await pruneEmptySubdirs(realMissionDir, runsCheck.realCandidate, false);
  }
}

async function sweepStepDir(
  realMissionDir: string,
  realStepDir: string,
  mission: TerminalExpiredMissionRecord,
  dryRun: boolean,
  report: DiskRetentionPolicyReport,
): Promise<void> {
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch((err) => {
      recordPolicyFsError(report, err, currentDir);
      return [];
    });
    for (const entry of entries) {
      const candidatePath = path.join(currentDir, entry.name);
      let check;
      try {
        check = await assertContainedEntry(realMissionDir, candidatePath);
      } catch (err) {
        recordPolicyFsError(report, err, candidatePath);
        report.skippedProtected += 1;
        continue;
      }
      if (!check.ok) {
        if (check.reason === "symlink" || check.reason === "outside_root") report.skippedProtected += 1;
        continue;
      }
      const lowerName = entry.name.toLowerCase();
      if (check.lstat.isDirectory()) {
        if (PROTECTED_DIRS.has(lowerName)) {
          report.skippedProtected += 1;
          continue;
        }
        await walk(check.realCandidate);
        continue;
      }
      if (!check.lstat.isFile()) continue;
      const relFromStep = path.relative(realStepDir, check.realCandidate);
      const inAttempts = isInsideAttemptsTree(relFromStep);
      if (isProtectedRegisteredProduct(check.realCandidate, mission, inAttempts)) {
        report.skippedProtected += 1;
        continue;
      }
      const ext = path.extname(lowerName);
      if (!inAttempts && (PERMANENT_FILENAMES.has(lowerName) || PROTECTED_EXTENSIONS.has(ext) || !MEDIA_EXTENSIONS.has(ext))) {
        report.skippedProtected += 1;
        continue;
      }
      report.candidateFiles += 1;
      const outcome = await safeUnlinkFile(realMissionDir, candidatePath, dryRun);
      if (!outcome.ok) {
        if (outcome.reason === "permission_denied" || outcome.reason === "busy_or_locked") {
          recordPolicyFsError(report, outcome.errorCode ?? outcome.reason, candidatePath);
        }
        report.skippedProtected += 1;
        continue;
      }
      if (outcome.deleted) report.deletedFiles += 1;
      report.freedBytes += outcome.bytes;
    }
  };
  await walk(realStepDir);
}

export async function runProducedWorkMediaRetention(
  db: Db,
  policy: EffectiveDiskRetentionPolicy,
  opts?: ProducedWorkMediaOptions,
): Promise<DiskRetentionPolicyReport> {
  const dryRun = opts?.dryRun ?? true;
  const retentionDays = policy.producedWorkMediaRetentionDays.value;
  if (retentionDays <= 0) {
    return {
      policy: "produced_work_media",
      dryRun,
      skippedReason: "disabled",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [],
    };
  }

  let expiredMissions: TerminalExpiredMissionRecord[];
  try {
    const cutoff = new Date((opts?.now ?? new Date()).getTime() - retentionDays * 24 * 60 * 60 * 1000);
    expiredMissions = await loadTerminalExpiredMissions(db, cutoff);
  } catch (err) {
    return {
      policy: "produced_work_media",
      dryRun,
      skippedReason: "db_guard_failed",
      candidateFiles: 0,
      deletedFiles: 0,
      freedBytes: 0,
      skippedProtected: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  const report: DiskRetentionPolicyReport = {
    policy: "produced_work_media",
    dryRun,
    candidateFiles: 0,
    deletedFiles: 0,
    freedBytes: 0,
    skippedProtected: 0,
    permissionDeniedCount: 0,
    errors: [],
  };

  const expiredByRoot = new Map<string, Map<string, TerminalExpiredMissionRecord>>();
  for (const mission of expiredMissions) {
    const root = await resolveCompanyWorkProductRoot(db, { companyId: mission.companyId, projectId: mission.projectId });
    if (!root) continue;
    let map = expiredByRoot.get(root);
    if (!map) {
      map = new Map();
      expiredByRoot.set(root, map);
    }
    map.set(mission.id, mission);
  }

  for (const [workProductRoot, missionMap] of expiredByRoot.entries()) {
    const missionsDir = path.join(workProductRoot, "missions");
    const entries = await fs.readdir(missionsDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const mission = missionMap.get(entry.name);
      if (!mission) {
        report.skippedProtected += 1;
        continue;
      }
      try {
        await sweepMissionDir(path.join(missionsDir, entry.name), mission, dryRun, report);
      } catch (err) {
        recordPolicyFsError(report, err, path.join(missionsDir, entry.name));
      }
    }
  }

  emitPolicyErrorSummaryWarning(report);
  return report;
}
