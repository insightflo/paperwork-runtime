import { describe, expect, it } from "vitest";
import { planTokenQuotaGrants } from "../services/token-quota-planner.js";

describe("planTokenQuotaGrants", () => {
  it("returns an empty grant list and leaves the pool unallocated for empty demands", () => {
    expect(planTokenQuotaGrants(125, [])).toEqual({
      totalPoolTokens: 125,
      grantedTotal: 0,
      unallocatedTokens: 125,
      grants: [],
    });
  });

  it("leaves surplus pool tokens unallocated after satisfying every demand", () => {
    expect(
      planTokenQuotaGrants(100, [
        { laneId: "alpha", demandTokens: 30, priority: 1, floorTokens: 10 },
        { laneId: "beta", demandTokens: 20, priority: 2, floorTokens: 5 },
      ]),
    ).toEqual({
      totalPoolTokens: 100,
      grantedTotal: 50,
      unallocatedTokens: 50,
      grants: [
        { laneId: "alpha", grantedTokens: 30, unmetTokens: 0, satisfied: true },
        { laneId: "beta", grantedTokens: 20, unmetTokens: 0, satisfied: true },
      ],
    });
  });

  it("honors floor guarantees before higher-priority lanes receive extra demand", () => {
    expect(
      planTokenQuotaGrants(15, [
        { laneId: "floor-lane", demandTokens: 10, priority: 1, floorTokens: 10 },
        { laneId: "hot-lane", demandTokens: 20, priority: 9 },
      ]),
    ).toEqual({
      totalPoolTokens: 15,
      grantedTotal: 15,
      unallocatedTokens: 0,
      grants: [
        { laneId: "floor-lane", grantedTokens: 10, unmetTokens: 0, satisfied: true },
        { laneId: "hot-lane", grantedTokens: 5, unmetTokens: 15, satisfied: false },
      ],
    });
  });

  it("allocates by descending priority, breaks ties by ascending lane id, and preserves input order", () => {
    expect(
      planTokenQuotaGrants(10, [
        { laneId: "zulu", demandTokens: 6, priority: 5 },
        { laneId: "alpha", demandTokens: 6, priority: 5 },
        { laneId: "beta", demandTokens: 8, priority: 9 },
      ]),
    ).toEqual({
      totalPoolTokens: 10,
      grantedTotal: 10,
      unallocatedTokens: 0,
      grants: [
        { laneId: "zulu", grantedTokens: 0, unmetTokens: 6, satisfied: false },
        { laneId: "alpha", grantedTokens: 2, unmetTokens: 4, satisfied: false },
        { laneId: "beta", grantedTokens: 8, unmetTokens: 0, satisfied: true },
      ],
    });
  });

  it("grants nothing when the pool is zero", () => {
    expect(
      planTokenQuotaGrants(0, [
        { laneId: "alpha", demandTokens: 7, priority: 1, floorTokens: 3 },
        { laneId: "beta", demandTokens: 5, priority: 2 },
      ]),
    ).toEqual({
      totalPoolTokens: 0,
      grantedTotal: 0,
      unallocatedTokens: 0,
      grants: [
        { laneId: "alpha", grantedTokens: 0, unmetTokens: 7, satisfied: false },
        { laneId: "beta", grantedTokens: 0, unmetTokens: 5, satisfied: false },
      ],
    });
  });

  it("sanitizes negative, NaN, infinite, and fractional token values", () => {
    for (const invalidPool of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const plan = planTokenQuotaGrants(invalidPool, [
        { laneId: "lane", demandTokens: 5, priority: 1 },
      ]);

      expect(plan).toEqual({
        totalPoolTokens: 0,
        grantedTotal: 0,
        unallocatedTokens: 0,
        grants: [
          { laneId: "lane", grantedTokens: 0, unmetTokens: 5, satisfied: false },
        ],
      });
    }

    expect(
      planTokenQuotaGrants(10.9, [
        { laneId: "negative-demand", demandTokens: -4, priority: 1, floorTokens: 2 },
        { laneId: "nan-demand", demandTokens: Number.NaN, priority: 1, floorTokens: 2 },
        { laneId: "fractional", demandTokens: 7.9, priority: 1, floorTokens: 3.9 },
        { laneId: "clamped-floor", demandTokens: 4, priority: 1, floorTokens: 9 },
      ]),
    ).toEqual({
      totalPoolTokens: 10,
      grantedTotal: 10,
      unallocatedTokens: 0,
      grants: [
        { laneId: "negative-demand", grantedTokens: 0, unmetTokens: 0, satisfied: true },
        { laneId: "nan-demand", grantedTokens: 0, unmetTokens: 0, satisfied: true },
        { laneId: "fractional", grantedTokens: 6, unmetTokens: 1, satisfied: false },
        { laneId: "clamped-floor", grantedTokens: 4, unmetTokens: 0, satisfied: true },
      ],
    });
  });
});
