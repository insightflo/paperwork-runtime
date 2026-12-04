// @vitest-environment node

import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type {
  DiskStorageBreakdownReport,
  InstanceDiskRetentionStatusResponse,
} from "@paperclipai/shared/types/disk-retention";
import { InstanceGeneralSettings, resolveGeneralSettingsTab } from "../InstanceGeneralSettings";
import { RetentionTab, formatRetentionBytes, sourceBadgeLabel } from "./RetentionTab";

const { retentionStatus, storageBreakdown } = vi.hoisted(() => ({
  retentionStatus: vi.fn((): InstanceDiskRetentionStatusResponse => ({
    effective: {
      enabled: { value: true, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: true },
      sessionLogRetentionDays: { value: 45, source: "env_paperwork", dbOverride: null, envKey: "PAPERWORK_SESSION_LOG_RETENTION_DAYS", envValue: 45, defaultValue: 30 },
      includeSharedCliSessions: { value: false, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: false },
      runLogRetentionDays: { value: 14, source: "db", dbOverride: 14, envKey: null, envValue: null, defaultValue: 7 },
      workCloneRetentionHours: { value: 72, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 72 },
      producedWorkMediaRetentionDays: { value: 14, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 14 },
      dbDumpKeep: { value: 1, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 1 },
      imagegenCacheRetentionHours: { value: 24, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 24 },
      agentWorkspaceRetentionDays: { value: 30, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 30 },
      buildScratchRetentionDays: { value: 3, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 3 },
      serviceLogRetentionDays: { value: 14, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 14 },
      serviceLogMaxMb: { value: 256, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 256 },
      pressureMonitorEnabled: { value: true, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: true },
      diskPressureWarnPercent: { value: 75, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 75 },
      diskPressureAutoSweepPercent: { value: 80, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 80 },
      diskPressureCriticalPercent: { value: 85, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 85 },
      pressureCooldownMinutes: { value: 30, source: "default", dbOverride: null, envKey: null, envValue: null, defaultValue: 30 },
    },
    lastRun: {
      runId: "run-1",
      startedAt: "2026-12-04T00:00:00.000Z",
      finishedAt: "2026-12-04T00:00:01.000Z",
      durationMs: 1000,
      dryRun: true,
      effectivePolicy: {} as never,
      policies: [
        { policy: "run_logs", dryRun: true, candidateFiles: 3, deletedFiles: 0, freedBytes: 2048, skippedProtected: 1, permissionDeniedCount: 2, errors: [] },
      ],
      totals: { candidateFiles: 3, deletedFiles: 0, freedBytes: 2048, skippedProtected: 1, errorCount: 0, permissionDeniedCount: 2 },
    },
    inFlight: false,
    outOfScope: ["heartbeat_runs_90d_archive_requires_ceo_approval"],
  })),
  storageBreakdown: vi.fn((): DiskStorageBreakdownReport => ({
    filesystem: {
      targetPath: "/srv/paperwork",
      physicalTotalBytes: 100 * 1024 * 1024 * 1024,
      physicalUsedBytes: 82 * 1024 * 1024 * 1024,
      physicalFreeBytes: 18 * 1024 * 1024 * 1024,
      physicalAvailableBytes: 18 * 1024 * 1024 * 1024,
      physicalUsedPercent: 81.5,
      measurementBasis: "statfs_physical",
      logicalWalkBytes: 4096,
    },
    thresholds: { monitorEnabled: true, warnPercent: 75, autoSweepPercent: 80, criticalPercent: 85, cooldownMinutes: 30 },
    pressureLevel: "auto_sweep",
    classes: [
      {
        classId: "imagegen_cache", label: "Imagegen Intermediate Cache", kind: "intermediate", reproducible: true,
        logicalBytes: 4096, allocatedBytes: 4096, fileCount: 3, permissionDeniedCount: 2, truncated: true, rootsScanned: ["/srv/paperwork/cache"],
      },
    ],
    totalTrackedLogicalBytes: 4096,
    totalTrackedAllocatedBytes: 4096,
    cached: false,
    computedAt: "2026-12-04T00:00:00.000Z",
    lastPressureEvent: { level: "auto_sweep", action: "auto_sweep", usedPercent: 81.5, occurredAt: "2026-12-04T00:00:00.000Z", reclaimedFilesystemBytes: 1024 },
  })),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQuery: (options?: { queryKey?: readonly unknown[] }) => {
    const key = Array.isArray(options?.queryKey) ? options.queryKey[1] : undefined;
    const data = key === "disk-retention"
      ? retentionStatus()
      : key === "disk-storage-breakdown"
        ? storageBreakdown()
        : { censorUsernameInLogs: false, llmStructuredApiKeyConfigured: false };
    return { data, isLoading: false, error: null };
  },
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

describe("RetentionTab", () => {
  it("resolves retention tab route and renders physical statfs gauge, breakdown table, thresholds, and retention policy", () => {
    expect(resolveGeneralSettingsTab("retention")).toBe("retention");

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/instance/settings/general?tab=retention"]}>
        <InstanceGeneralSettings />
      </MemoryRouter>,
    );

    expect(html).toContain("Retention");
    expect(html).toContain("Disk 82%");
    expect(html).toContain("Physical disk usage (statfs)");
    expect(html).toContain("81.5%");
    expect(html).toContain("Auto-Sweep");
    expect(html).toContain("Imagegen Intermediate Cache");
    expect(html).toContain("Truncated");
    expect(html).toContain("EACCES 2");
    expect(html).toContain("Disk pressure thresholds");
    expect(html).toContain("Save pressure thresholds");
    expect(html).toContain("Include shared CLI sessions");
    expect(html).toContain("ENV: PAPERWORK_SESSION_LOG_RETENTION_DAYS");
    expect(html).toContain("DB");
    expect(html).toContain("Default");
    expect(html).toContain("content.json");
    expect(html).toContain("heartbeat_runs");
    expect(html).toContain("Dry Run Preview");
    expect(html).toContain("2.0 KB");
    expect(html).toContain("Run Live Cleanup");
    expect(html).not.toContain("Confirm Live Cleanup");
  });

  it("formats byte sizes and maps source badges accurately", () => {
    expect(formatRetentionBytes(512)).toBe("512 B");
    expect(formatRetentionBytes(2048)).toBe("2.0 KB");
    expect(sourceBadgeLabel("env_paperclip", "PAPERCLIP_DB_DUMP_KEEP").text).toBe("ENV: PAPERCLIP_DB_DUMP_KEEP");
    const html = renderToStaticMarkup(<RetentionTab />);
    expect(html).toContain("CLI Session Logs");
    expect(html).toContain("Imagegen Cache");
    expect(html).toContain("Agent Workspaces");
    expect(html).toContain("Build Scratch");
  });
});
