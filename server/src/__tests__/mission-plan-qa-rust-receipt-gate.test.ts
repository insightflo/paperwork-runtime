import { describe, expect, it, vi } from "vitest";
import * as missionCoreS9 from "../services/missions/mission-core-client-s9.js";
import { reviewPlanAgainstIntent, type PlanQaDiagnostic } from "../services/missions/mission-plan-qa.js";
import type { PlanningArtifactTool } from "../services/missions/mission-plan-publication-contract.js";
import { publicationContract } from "./helpers/mission-publication-fixture.js";

const TOOLS: PlanningArtifactTool[] = [
  {
    name: "manual-onboarding-publish",
    enabled: true,
    adapterConfig: {
      artifactContract: {
        ...publicationContract("publication"),
        consumerParams: { html: "sourceHtmlPath", receipt: "qaResultPath" },
      },
    },
  },
  {
    name: "manual-onboarding-qa",
    enabled: true,
    adapterConfig: {
      artifactContract: publicationContract("qa"),
    },
  },
];

describe("mission-plan-qa Rust early-return Stage 40 receipt gate", () => {
  it("returns an empty Rust 9D verdict directly without TS supplemental diagnostics", () => {
    const spy = vi.spyOn(missionCoreS9, "reviewPlanAgainstIntentViaRust").mockReturnValue([]);
    try {
      const diagnostics = reviewPlanAgainstIntent({
        intent: { publish: true, audienceSplit: false, scenario: false, signals: [] },
        selectedExecutionUnits: [
          { id: "action-5", kind: "action", toolNames: [] },
          { id: "qa-6", kind: "qa", toolNames: [], dependsOn: ["action-5"] },
          { id: "action-8", kind: "action", toolNames: ["manual-onboarding-publish"], dependsOn: ["qa-6"] },
        ],
        tools: TOOLS,
      });
      expect(diagnostics).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("returns Rust 9D diagnostics directly without TS merging or deduping", () => {
    const rustDiagnostics: PlanQaDiagnostic[] = [
      { code: "missing_publication_qa_receipt_tool", severity: "invalid", message: "from rust" },
    ];
    const spy = vi.spyOn(missionCoreS9, "reviewPlanAgainstIntentViaRust").mockReturnValue(rustDiagnostics);
    try {
      const diagnostics = reviewPlanAgainstIntent({
        intent: { publish: true, audienceSplit: false, scenario: false, signals: [] },
        selectedExecutionUnits: [
          { id: "action-8", kind: "action", toolNames: ["manual-onboarding-publish"] },
        ],
        tools: TOOLS,
      });
      expect(diagnostics).toEqual(rustDiagnostics);
    } finally {
      spy.mockRestore();
    }
  });
});
