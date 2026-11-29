import { describe, expect, it } from "vitest";
import {
  summarizeDailyCostLedger,
  type CostLedgerEntry,
} from "../services/cost-ledger-summary.js";

function entry(dayIso: string, usd: number, tokens: number, adapterType = "devin_local"): CostLedgerEntry {
  return { dayIso, adapterType, usd, tokens };
}

describe("summarizeDailyCostLedger", () => {
  it("returns an empty deterministic summary for an empty ledger", () => {
    expect(summarizeDailyCostLedger([])).toEqual({
      totalUsd: 0,
      totalTokens: 0,
      daily: [],
      peakDayIso: null,
      overDailyCapDays: [],
    });
  });

  it("aggregates entries by day, sorts days ascending, and rounds usd totals to four decimals", () => {
    const summary = summarizeDailyCostLedger([
      entry("2026-03-02", 0.2, 20, "claude_local"),
      entry("2026-03-01", 0.123456789, 10),
      entry("2026-03-02", 0.333333333, 30, "codex_local"),
      entry("2026-03-03", 0.1, 5),
    ]);

    expect(summary).toEqual({
      totalUsd: 0.7568,
      totalTokens: 65,
      daily: [
        {
          dayIso: "2026-03-01",
          totalUsd: 0.1235,
          totalTokens: 10,
          entries: 1,
        },
        {
          dayIso: "2026-03-02",
          totalUsd: 0.5333,
          totalTokens: 50,
          entries: 2,
        },
        {
          dayIso: "2026-03-03",
          totalUsd: 0.1,
          totalTokens: 5,
          entries: 1,
        },
      ],
      peakDayIso: "2026-03-02",
      overDailyCapDays: [],
    });
  });

  it("breaks peak-day ties by the earliest dayIso", () => {
    const summary = summarizeDailyCostLedger([
      entry("2026-03-02", 0.5, 20),
      entry("2026-03-01", 0.5, 10),
      entry("2026-03-03", 0.1, 30),
    ]);

    expect(summary.peakDayIso).toBe("2026-03-01");
  });

  it("lists only days strictly over a positive daily cap", () => {
    const entries = [
      entry("2026-03-01", 0.5001, 10),
      entry("2026-03-02", 0.5, 20),
      entry("2026-03-03", 0.75, 30),
    ];

    expect(summarizeDailyCostLedger(entries, 0.5).overDailyCapDays).toEqual([
      "2026-03-01",
      "2026-03-03",
    ]);
    expect(summarizeDailyCostLedger(entries).overDailyCapDays).toEqual([]);
    expect(summarizeDailyCostLedger(entries, 0).overDailyCapDays).toEqual([]);
  });

  it("sanitizes negative and NaN usd and token values to zero", () => {
    const summary = summarizeDailyCostLedger([
      entry("2026-03-01", -2.5, -10),
      entry("2026-03-01", Number.NaN, Number.NaN),
      entry("2026-03-01", 0.25, 40),
    ]);

    expect(summary).toEqual({
      totalUsd: 0.25,
      totalTokens: 40,
      daily: [
        {
          dayIso: "2026-03-01",
          totalUsd: 0.25,
          totalTokens: 40,
          entries: 3,
        },
      ],
      peakDayIso: "2026-03-01",
      overDailyCapDays: [],
    });
  });
});
