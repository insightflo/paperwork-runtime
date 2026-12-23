import { describe, expect, it } from "vitest";
import { workflowStepDefinitionSchema } from "@paperwork/shared/validators/workflow";
import { normalizeWorkflowSteps } from "../services/workflow/normalize-definition-steps.js";

/**
 * QA-REVIEW-INTENSITY S1a: the optional step field `reviewIntensity`
 * ("light" | "standard" | "strict") must be accepted by the shared step
 * schema, rejected when invalid, and preserved by save-time step
 * normalization so the field survives the definition round-trip.
 */
describe("workflow step reviewIntensity field (S1a)", () => {
  it("accepts each intensity value and keeps it after schema parse", () => {
    for (const value of ["light", "standard", "strict"] as const) {
      const parsed = workflowStepDefinitionSchema.parse({ id: "qa-1", reviewIntensity: value });
      expect(parsed.reviewIntensity).toBe(value);
    }
  });

  it("rejects an invalid intensity value", () => {
    const result = workflowStepDefinitionSchema.safeParse({ id: "qa-1", reviewIntensity: "intense" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path[0] === "reviewIntensity")).toBe(true);
    }
  });

  it("accepts an absent intensity value (later resolved as standard)", () => {
    const parsed = workflowStepDefinitionSchema.parse({ id: "qa-1" });
    expect(parsed.reviewIntensity).toBeUndefined();
  });

  it("round-trips the field through save-time step normalization", () => {
    const steps = normalizeWorkflowSteps([
      { id: "qa-1", name: "Check report", agentId: "agent-1", dependencies: [], reviewIntensity: "light" },
    ]);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.reviewIntensity).toBe("light");
  });
});
