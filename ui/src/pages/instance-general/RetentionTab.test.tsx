// @vitest-environment node

import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { InstanceDiskRetentionStatusResponse } from "@paperclipai/shared/types/disk-retention";
import { InstanceGeneralSettings, resolveGeneralSettingsTab } from "../InstanceGeneralSettings";
import { RetentionTab, formatRetentionBytes, sourceBadgeLabel } from "./RetentionTab";

const { retentionStatus } = vi.hoisted(() => ({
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
        { policy: "run_logs", dryRun: true, candidateFiles: 3, deletedFiles: 0, freedBytes: 2048, skippedProtected: 1, errors: [] },
      ],
      totals: { candidateFiles: 3, deletedFiles: 0, freedBytes: 2048, skippedProtected: 1, errorCount: 0 },
    },
    inFlight: false,
    outOfScope: ["heartbeat_runs_90d_archive_requires_ceo_approval"],
  })),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQuery: (options?: { queryKey?: readonly unknown[] }) => {
    const key = Array.isArray(options?.queryKey) ? options.queryKey[1] : undefined;
    return {
      data: key === "disk-retention" ? retentionStatus() : { censorUsernameInLogs: false, llmStructuredApiKeyConfigured: false },
      isLoading: false,
      error: null,
    };
  },
}));

vi.mock("../../context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }),
}));

describe("RetentionTab", () => {
  it("resolves retention tab route and renders source badges, safety toggles, and dry-run preview table", () => {
    expect(resolveGeneralSettingsTab("retention")).toBe("retention");

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/instance/settings/general?tab=retention"]}>
        <InstanceGeneralSettings />
      </MemoryRouter>,
    );

    expect(html).toContain("Retention");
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
    expect(renderToStaticMarkup(<RetentionTab />)).toContain("CLI Session Logs");
  });
});
