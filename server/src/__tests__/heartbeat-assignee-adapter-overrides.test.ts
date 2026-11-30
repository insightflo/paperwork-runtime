import { describe, expect, it } from "vitest";
import { parseIssueAssigneeAdapterOverrides } from "../services/heartbeat-assignee-adapter-overrides.ts";

describe("parseIssueAssigneeAdapterOverrides", () => {
  it("ignores untrusted per-call fuse policy while preserving ordinary adapter overrides", () => {
    const parsed = parseIssueAssigneeAdapterOverrides({
      adapterConfig: {
        autoApproveTools: true,
        perCallTimeFuse: {
          profile: "long",
          profiles: { long: 900_000 },
          defaultBudgetMs: 900_000,
          toolProfiles: { bash: "long" },
        },
      },
      useProjectWorkspace: true,
    });

    expect(parsed).toEqual({
      adapterConfig: { autoApproveTools: true },
      useProjectWorkspace: true,
    });
  });

  it("treats an override that only carries fuse policy as no adapter override", () => {
    expect(parseIssueAssigneeAdapterOverrides({
      adapterConfig: { perCallTimeFuse: { defaultBudgetMs: 900_000 } },
    })).toBeNull();
  });
});
