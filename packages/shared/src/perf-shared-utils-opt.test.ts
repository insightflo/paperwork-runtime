import { describe, expect, it } from "vitest";
import {
  buildAgentMentionHref,
  buildProjectMentionHref,
  extractAgentMentionIds,
  extractProjectMentionIds,
} from "./project-mentions.js";
import { pluginManifestV1Schema } from "./validators/plugin.js";

describe("shared utility performance regressions", () => {
  it("keeps mention extraction correct across sequential scans", () => {
    const firstProject = buildProjectMentionHref("project-one");
    const secondProject = buildProjectMentionHref("project-two");
    expect(extractProjectMentionIds(`[@One](${firstProject})`)).toEqual(["project-one"]);
    expect(extractProjectMentionIds(`[@Two](${secondProject})`)).toEqual(["project-two"]);

    const firstAgent = buildAgentMentionHref("agent-one");
    const secondAgent = buildAgentMentionHref("agent-two");
    expect(extractAgentMentionIds(`[@One](${firstAgent})`)).toEqual(["agent-one"]);
    expect(extractAgentMentionIds(`[@Two](${secondAgent})`)).toEqual(["agent-two"]);
  });

  it("preserves duplicate key ordering while validating plugin manifests", () => {
    const manifest = {
      id: "perf-test",
      apiVersion: 1,
      version: "1.0.0",
      displayName: "Perf Test",
      description: "Performance regression test plugin",
      author: "Paperclip",
      categories: ["automation"],
      capabilities: ["jobs.schedule"],
      entrypoints: { worker: "dist/worker.js" },
      jobs: ["beta", "alpha", "alpha", "beta", "alpha"].map((jobKey) => ({
        jobKey,
        displayName: jobKey,
      })),
    };

    const result = pluginManifestV1Schema.safeParse(manifest);
    expect(result.success).toBe(false);
    if (!result.success) {
      const duplicateIssue = result.error.issues.find((issue) => issue.path[0] === "jobs");
      expect(duplicateIssue?.message).toBe("Duplicate job keys: alpha, beta");
    }
  });
});
