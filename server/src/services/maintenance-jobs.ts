import type { Db } from "@paperwork/db";
import { createAgentMemoryFactsCleanupJob } from "./agent-memory-facts-cleanup.js";
import { createAuditLogCleanupJob } from "./audit-log-cleanup.js";
import { createDiskPressureWatcherJob } from "./disk-retention/disk-pressure.js";
import { createDiskRetentionJob } from "./disk-retention/index.js";
import { createHeartbeatRunArchiveJob } from "./heartbeat-run-archive.js";
import { createHeartbeatRunOutputRetentionJob } from "./heartbeat-run-output-retention.js";
import { createDeliveryRetryWorker } from "./srb/delivery-retry-worker.js";
import { createNonceCleanupJob } from "./srb/nonce-cleanup.js";

export interface MaintenanceShutdownOwner {
  stop(): void;
  drain(): Promise<void>;
}

export function registerMaintenanceJobs(
  db: Db,
  opts: {
    registerOwner: (name: string, owner: MaintenanceShutdownOwner) => void;
    stopping: boolean;
  },
): void {
  const jobs: Array<[string, { start(): void } & MaintenanceShutdownOwner]> = [
    ["srb-delivery-retry", createDeliveryRetryWorker(db)],
    ["srb-nonce-cleanup", createNonceCleanupJob(db)],
    ["audit-log-cleanup", createAuditLogCleanupJob(db)],
    ["heartbeat-run-output-retention", createHeartbeatRunOutputRetentionJob(db)],
    ["heartbeat-run-archive", createHeartbeatRunArchiveJob(db)],
    ["disk-retention", createDiskRetentionJob(db)],
    ["disk-pressure-watcher", createDiskPressureWatcherJob(db)],
    ["agent-memory-facts-cleanup", createAgentMemoryFactsCleanupJob(db)],
  ];
  for (const [name, job] of jobs) {
    opts.registerOwner(name, job);
    if (!opts.stopping) job.start();
  }
}
