// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  formatRunCostUsd,
  resolveRunCostPricing,
  RunCostValue,
  UNKNOWN_COST_GLYPH,
} from "../RunCostValue";

const render = (props: Parameters<typeof RunCostValue>[0]) =>
  renderToStaticMarkup(<RunCostValue {...props} />);

describe("resolveRunCostPricing", () => {
  it("marks unknown pricing as unknown even with a numeric zero fallback", () => {
    expect(resolveRunCostPricing({ usageJson: { costUsd: null, costPricingStatus: "unknown" } })).toEqual({
      status: "unknown",
      costUsd: null,
    });
    expect(resolveRunCostPricing({ usageJson: { costUsd: 0, costPricingStatus: "unknown" } })).toEqual({
      status: "unknown",
      costUsd: 0,
    });
  });

  it("treats a null cost without a zero status as unknown pricing", () => {
    expect(resolveRunCostPricing({ usageJson: { costUsd: null } }).status).toBe("unknown");
    expect(resolveRunCostPricing({ usageJson: { costUsd: null, costPricingStatus: "partial" } })).toEqual({
      status: "unknown",
      costUsd: null,
    });
  });

  it("keeps explicit zero pricing", () => {
    expect(resolveRunCostPricing({ usageJson: { costUsd: 0, costPricingStatus: "zero" } })).toEqual({
      status: "zero",
      costUsd: 0,
    });
    expect(resolveRunCostPricing({ usageJson: { costUsd: 0 } })).toEqual({ status: "zero", costUsd: 0 });
    expect(
      resolveRunCostPricing({ usageJson: { billingType: "subscription_included", costUsd: null } }),
    ).toEqual({ status: "zero", costUsd: 0 });
  });

  it("keeps priced and partial costs numeric", () => {
    expect(resolveRunCostPricing({ usageJson: { costUsd: 0.12 } })).toEqual({ status: "exact", costUsd: 0.12 });
    expect(resolveRunCostPricing({ usageJson: { costUsd: 0.12, costPricingStatus: "partial" } })).toEqual({
      status: "partial",
      costUsd: 0.12,
    });
  });

  it("reads the result payload as a fallback and reports runs without cost data as unavailable", () => {
    expect(resolveRunCostPricing({ usageJson: { inputTokens: 5 }, resultJson: { costUsd: 1.5 } })).toEqual({
      status: "exact",
      costUsd: 1.5,
    });
    expect(
      resolveRunCostPricing({ usageJson: { costUsd: 0, inputTokens: 5 }, resultJson: { costUsd: 1.25 } }),
    ).toEqual({ status: "exact", costUsd: 1.25 });
    expect(resolveRunCostPricing({ usageJson: { inputTokens: 5 } }).status).toBe("unavailable");
    expect(resolveRunCostPricing(null).status).toBe("unavailable");
  });
});

describe("formatRunCostUsd", () => {
  it("formats with the requested precision and never prints NaN", () => {
    expect(formatRunCostUsd(0, 2)).toBe("$0.00");
    expect(formatRunCostUsd(0.1234, 4)).toBe("$0.1234");
    expect(formatRunCostUsd(Number.NaN)).toBe(UNKNOWN_COST_GLYPH);
  });
});

describe("RunCostValue", () => {
  it("renders the em dash badge for unknown pricing (null cost)", () => {
    const html = render({ run: { usageJson: { costUsd: null, costPricingStatus: "unknown" } } });

    expect(html).toContain(UNKNOWN_COST_GLYPH);
    expect(html).toContain('data-pricing-status="unknown"');
    expect(html).toContain('title="가격 미정"');
    expect(html).toContain('aria-label="가격 미정"');
    expect(html).not.toContain("$0.00");
  });

  it("renders the em dash badge for unknown pricing with a numeric zero fallback", () => {
    const html = render({ run: { usageJson: { costUsd: 0, costPricingStatus: "unknown" } } });

    expect(html).toContain(UNKNOWN_COST_GLYPH);
    expect(html).toContain('data-pricing-status="unknown"');
    expect(html).not.toContain("$0.00");
  });

  it("keeps numeric formatting for explicit zero pricing", () => {
    const html = render({ run: { usageJson: { costUsd: 0, costPricingStatus: "zero" } } });

    expect(html).toContain("$0.00");
    expect(html).toContain('data-pricing-status="zero"');
    expect(html).not.toContain('data-pricing-status="unknown"');
  });

  it("keeps the caller zero label for legacy placeholder sites", () => {
    const html = render({
      run: { usageJson: { costUsd: 0, costPricingStatus: "zero" } },
      zeroLabel: "-",
    });

    expect(html).toContain(">-<");
    expect(html).not.toContain(UNKNOWN_COST_GLYPH);
  });

  it("keeps priced and partial costs numeric with the requested precision", () => {
    expect(render({ run: { usageJson: { costUsd: 0.12 } }, fractionDigits: 4 })).toContain("$0.1200");
    const partial = render({
      run: { usageJson: { costUsd: 0.12, costPricingStatus: "partial" } },
    });
    expect(partial).toContain("$0.12");
    expect(partial).toContain('data-pricing-status="partial"');
  });

  it("never fabricates $0.00 for a run that reported no cost data", () => {
    expect(render({ run: { usageJson: null } })).toBe("");
    expect(render({ run: { usageJson: { inputTokens: 3 } } })).toBe("");
    expect(render({ run: { usageJson: { inputTokens: 3 } }, zeroLabel: "-" })).toContain(">-<");
  });
});
