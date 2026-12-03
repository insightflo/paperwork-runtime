import { describe, expect, it } from "vitest";
import { isAdoptProducerEditsEligible } from "../services/missions/mission-owner-adopt-producer-edits.js";

describe("stale producer rebind diagnostic P0", () => {
  it.each(["producer_rebind_bytes_changed", "producer_rebind_iteration_mismatch"])(
    "marks stale-producer diagnostic %s as adopt-producer-edits eligible",
    (conflictReason) => {
      expect(
        isAdoptProducerEditsEligible({
          dispatchError: "workproduct_selector_stale_producer",
          producerRebindDiagnostic: { conflictReason },
        }),
      ).toBe(true);
    },
  );

  it("keeps direct byte mismatch eligible and rejects unrelated or absent diagnostics", () => {
    expect(isAdoptProducerEditsEligible({ dispatchError: "workproduct_selector_rebind_bytes_mismatch" })).toBe(true);
    expect(isAdoptProducerEditsEligible({ dispatchError: "workproduct_selector_checkpoint_adoption_bytes_mismatch" })).toBe(true);
    expect(
      isAdoptProducerEditsEligible({
        dispatchError: "workproduct_selector_stale_producer",
        producerRebindDiagnostic: { conflictReason: "producer_rebind_not_generation_only" },
      }),
    ).toBe(false);
    expect(
      isAdoptProducerEditsEligible({
        dispatchError: "workproduct_selector_stale_producer",
      }),
    ).toBe(false);
    expect(isAdoptProducerEditsEligible(null)).toBe(false);
  });
});
