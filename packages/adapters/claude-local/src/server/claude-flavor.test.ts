import { describe, expect, it } from "vitest";
import { buildClaudeVisionDelegationBrief } from "./claude-flavor.js";

describe("buildClaudeVisionDelegationBrief", () => {
  it("keeps the vision safety contract in a compact prompt section", () => {
    const brief = buildClaudeVisionDelegationBrief({
      visionCommand: "",
      visionModel: "",
    });

    expect(brief.length).toBeLessThan(500);
    expect(brief).toContain("never use Read on .png, .jpg, .jpeg, .webp, or .gif paths");
    expect(brief).toContain("$PAPERCLIP_VISION_COMMAND <image-path>");
    expect(brief).toContain("continue from its text result");
    expect(brief).toContain("block with a clear setup error");
    expect(brief).not.toContain("- Example:");
  });

  it("uses the configured helper command and model hint", () => {
    const brief = buildClaudeVisionDelegationBrief({
      visionCommand: "vision-probe",
      visionModel: "vision-test-model",
    });

    expect(brief).toContain("vision-probe <image-path>");
    expect(brief).toContain("vision-test-model");
  });
});
