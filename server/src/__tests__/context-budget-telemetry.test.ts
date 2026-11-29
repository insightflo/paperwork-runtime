import { describe, expect, it } from "vitest";
import { summarizeContextPipelineTelemetry } from "../services/context-budget-telemetry.js";

describe("summarizeContextPipelineTelemetry", () => {
  it("returns zeroed telemetry for empty stages", () => {
    expect(summarizeContextPipelineTelemetry([])).toEqual({
      stageCount: 0,
      initialTokens: 0,
      finalTokens: 0,
      totalSavedTokens: 0,
      compressionRatioPct: 0,
      totalDurationMs: 0,
      topSavingStage: null,
    });
  });

  it("summarizes multi-stage reduction telemetry and selects the top saving stage", () => {
    expect(summarizeContextPipelineTelemetry([
      { stage: "ingest", beforeTokens: 1_000, afterTokens: 800, durationMs: 10 },
      { stage: "prune", beforeTokens: 800, afterTokens: 500, durationMs: 20 },
      { stage: "compress", beforeTokens: 500, afterTokens: 367, durationMs: 30 },
    ])).toEqual({
      stageCount: 3,
      initialTokens: 1_000,
      finalTokens: 367,
      totalSavedTokens: 633,
      compressionRatioPct: 63.3,
      totalDurationMs: 60,
      topSavingStage: "prune",
    });
  });

  it("breaks top-saving ties by earliest occurrence", () => {
    const telemetry = summarizeContextPipelineTelemetry([
      { stage: "first", beforeTokens: 500, afterTokens: 400, durationMs: 1 },
      { stage: "second", beforeTokens: 400, afterTokens: 300, durationMs: 1 },
      { stage: "third", beforeTokens: 300, afterTokens: 250, durationMs: 1 },
    ]);

    expect(telemetry.totalSavedTokens).toBe(250);
    expect(telemetry.topSavingStage).toBe("first");
  });

  it("returns null topSavingStage when no stage saved tokens", () => {
    const telemetry = summarizeContextPipelineTelemetry([
      { stage: "unchanged", beforeTokens: 100, afterTokens: 100, durationMs: 2 },
      { stage: "increased", beforeTokens: 100, afterTokens: 120, durationMs: 3 },
    ]);

    expect(telemetry.totalSavedTokens).toBe(0);
    expect(telemetry.topSavingStage).toBeNull();
  });

  it("returns zero compression ratio when initial tokens are zero", () => {
    expect(summarizeContextPipelineTelemetry([
      { stage: "empty-input", beforeTokens: 0, afterTokens: 0, durationMs: 3.456 },
    ])).toEqual({
      stageCount: 1,
      initialTokens: 0,
      finalTokens: 0,
      totalSavedTokens: 0,
      compressionRatioPct: 0,
      totalDurationMs: 3.46,
      topSavingStage: null,
    });
  });

  it("sanitizes negative and NaN numeric fields to zero", () => {
    const telemetry = summarizeContextPipelineTelemetry([
      { stage: "invalid", beforeTokens: -50, afterTokens: Number.NaN, durationMs: -1 },
      { stage: "valid", beforeTokens: 200, afterTokens: 50, durationMs: 10.456 },
    ]);

    expect(telemetry).toEqual({
      stageCount: 2,
      initialTokens: 0,
      finalTokens: 50,
      totalSavedTokens: 150,
      compressionRatioPct: 0,
      totalDurationMs: 10.46,
      topSavingStage: "valid",
    });
  });
});
