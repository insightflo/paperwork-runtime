import { describe, expect, it } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";

describe("buildPaperclipRuntimeBrief per-run harness section", () => {
  it("renders the 3-line harness brief when enabled at depth 0 and stays within compact byte budget", () => {
    const baseline = buildPaperclipRuntimeBrief({ issueId: "issue-1" });
    const withHarness = buildPaperclipRuntimeBrief({
      issueId: "issue-1",
      paperworkRunHarnessEnabled: true,
      paperworkRunHarnessDepth: 0,
    });

    const addedBytes = Buffer.byteLength(withHarness, "utf8") - Buffer.byteLength(baseline, "utf8");
    expect(addedBytes).toBeGreaterThan(200);
    expect(addedBytes).toBeLessThanOrEqual(550);
    expect(withHarness).toContain("Per-run execution harness:");
    expect(withHarness).toContain("quick/medium tasks directly");
    expect(withHarness).toContain("`estimatedMinutes`");
    expect(withHarness).toContain(">=8m");
    expect(withHarness).toContain("`harness_route`");
    expect(withHarness).toContain("POST $PAPERCLIP_API_BASE_URL/heartbeat-runs/$PAPERCLIP_RUN_ID/harness/route");
    expect(withHarness).toContain("Bearer $PAPERCLIP_API_KEY");
    expect(withHarness).toContain("`harness_fanout`");
    expect(withHarness).toContain("`writeTargets`");
    expect(withHarness).toContain("`sharp`/`degrade_to_sharp`");
    expect(withHarness).toContain("depth-1 slices cannot split further");
  });

  it("omits the harness section when unset, disabled, or at depth 1", () => {
    expect(buildPaperclipRuntimeBrief({ issueId: "issue-1" })).not.toContain("Per-run execution harness:");
    expect(
      buildPaperclipRuntimeBrief({
        issueId: "issue-1",
        paperworkRunHarnessEnabled: false,
        paperworkRunHarnessDepth: 0,
      }),
    ).not.toContain("Per-run execution harness:");
    expect(
      buildPaperclipRuntimeBrief({
        issueId: "issue-1",
        paperworkRunHarnessEnabled: true,
        paperworkRunHarnessDepth: 1,
      }),
    ).not.toContain("Per-run execution harness:");
  });
});
