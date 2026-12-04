import type {
  DiskRetentionErrorCategory,
  DiskRetentionPolicyReport,
} from "@paperclipai/shared/types/disk-retention";
import { logger } from "../../middleware/logger.js";

export const MAX_PERMISSION_DENIED_SAMPLES = 5;

const PERMISSION_DENIED_CODES = new Set(["EACCES", "EPERM", "permission_denied"]);
const BUSY_OR_LOCKED_CODES = new Set(["EBUSY", "EAGAIN", "ETXTBSY", "busy_or_locked"]);
const IO_ERROR_CODES = new Set(["EIO", "EROFS", "ENOSPC", "ESTALE", "ENAMETOOLONG"]);

const VALID_CATEGORIES = new Set<DiskRetentionErrorCategory>([
  "permission_denied",
  "busy_or_locked",
  "io_error",
  "guard_error",
  "unknown",
]);

export function classifyFsError(err: unknown): DiskRetentionErrorCategory {
  if (typeof err === "string") {
    if (PERMISSION_DENIED_CODES.has(err)) return "permission_denied";
    if (BUSY_OR_LOCKED_CODES.has(err)) return "busy_or_locked";
    if (IO_ERROR_CODES.has(err)) return "io_error";
    if (err === "guard_error") return "guard_error";
    return "unknown";
  }
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") {
    if (PERMISSION_DENIED_CODES.has(code)) return "permission_denied";
    if (BUSY_OR_LOCKED_CODES.has(code)) return "busy_or_locked";
    if (IO_ERROR_CODES.has(code)) return "io_error";
  }
  return "unknown";
}

function formatErrorMessage(err: unknown, filePath?: string): string {
  const base = err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
  return filePath ? `${filePath}: ${base}` : base;
}

export function recordPolicyFsError(
  report: DiskRetentionPolicyReport,
  categoryOrErr: DiskRetentionErrorCategory | unknown,
  filePath?: string,
): DiskRetentionErrorCategory {
  const category =
    typeof categoryOrErr === "string" && VALID_CATEGORIES.has(categoryOrErr as DiskRetentionErrorCategory)
      ? (categoryOrErr as DiskRetentionErrorCategory)
      : classifyFsError(categoryOrErr);

  report.errorSummary ??= {};
  report.errorSummary[category] = (report.errorSummary[category] ?? 0) + 1;

  if (category === "permission_denied") {
    report.permissionDeniedCount = (report.permissionDeniedCount ?? 0) + 1;
    if (filePath) {
      report.samplePermissionDeniedPaths ??= [];
      if (
        report.samplePermissionDeniedPaths.length < MAX_PERMISSION_DENIED_SAMPLES &&
        !report.samplePermissionDeniedPaths.includes(filePath)
      ) {
        report.samplePermissionDeniedPaths.push(filePath);
      }
    }
    return category;
  }

  if (category === "busy_or_locked") {
    return category;
  }

  report.errors.push(formatErrorMessage(categoryOrErr, filePath));
  return category;
}

export function emitPolicyErrorSummaryWarning(report: DiskRetentionPolicyReport): void {
  const deniedCount = report.permissionDeniedCount ?? 0;
  if (deniedCount <= 0) return;
  logger.warn(
    {
      policy: report.policy,
      permissionDeniedCount: deniedCount,
      samplePermissionDeniedPaths: report.samplePermissionDeniedPaths ?? [],
    },
    "Disk retention skipped permission-denied paths",
  );
}
