import {
  formatDatabaseBackupResult,
  runDatabaseBackup,
  type Db,
} from "@paperclipai/db";
import { resolveDbBackupFilenamePrefix } from "@paperclipai/db/db-defaults";
import { logger } from "../middleware/logger.js";
import {
  beginDatabaseBackupFlight,
  endDatabaseBackupFlight,
} from "./database-backup-flight-state.js";
import { resolveEffectiveDiskRetentionPolicy } from "./disk-retention/config.js";

export async function runScheduledDatabaseBackup(input: {
  db: Db;
  connectionString: string;
  backupDir: string;
  configuredRetentionDays: number;
}): Promise<void> {
  // 인앱 백업 flight 를 공유 마커로 알린다(주기 정리 작업의 동시 UPDATE 자제,
  // a1-opt-plan.md §3-3). 실패 여부와 무관하게 finally 에서 해제한다.
  beginDatabaseBackupFlight();
  try {
    const effective = await resolveEffectiveDiskRetentionPolicy(input.db).catch(() => null);
    const dbDumpKeep = effective?.dbDumpKeep.value;
    const retentionDays =
      dbDumpKeep === 0
        ? Math.max(input.configuredRetentionDays, 3650)
        : dbDumpKeep !== undefined
          ? Math.max(input.configuredRetentionDays, dbDumpKeep)
          : input.configuredRetentionDays;
    const result = await runDatabaseBackup({
      connectionString: input.connectionString,
      backupDir: input.backupDir,
      retentionDays,
      filenamePrefix: resolveDbBackupFilenamePrefix(),
    });
    logger.info(
      {
        backupFile: result.backupFile,
        sizeBytes: result.sizeBytes,
        prunedCount: result.prunedCount,
        backupDir: input.backupDir,
        retentionDays,
      },
      `Automatic database backup complete: ${formatDatabaseBackupResult(result)}`,
    );
  } catch (err) {
    logger.error({ err, backupDir: input.backupDir }, "Automatic database backup failed");
  } finally {
    endDatabaseBackupFlight();
  }
}
