export interface ContextStageMetric {
  stage: string;
  beforeTokens: number;
  afterTokens: number;
  durationMs: number;
}

export interface ContextPipelineTelemetry {
  stageCount: number;
  initialTokens: number;
  finalTokens: number;
  totalSavedTokens: number;
  compressionRatioPct: number;
  totalDurationMs: number;
  topSavingStage: string | null;
}

function sanitizeNonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function summarizeContextPipelineTelemetry(
  stages: readonly ContextStageMetric[],
): ContextPipelineTelemetry {
  if (stages.length === 0) {
    return {
      stageCount: 0,
      initialTokens: 0,
      finalTokens: 0,
      totalSavedTokens: 0,
      compressionRatioPct: 0,
      totalDurationMs: 0,
      topSavingStage: null,
    };
  }

  let initialTokens = 0;
  let finalTokens = 0;
  let totalSavedTokens = 0;
  let totalDurationMs = 0;
  let topSavingStage: string | null = null;
  let topSavingTokens = 0;

  stages.forEach((stage, index) => {
    const beforeTokens = sanitizeNonNegativeFinite(stage.beforeTokens);
    const afterTokens = sanitizeNonNegativeFinite(stage.afterTokens);
    const durationMs = sanitizeNonNegativeFinite(stage.durationMs);
    const savedTokens = Math.max(0, beforeTokens - afterTokens);

    if (index === 0) initialTokens = beforeTokens;
    if (index === stages.length - 1) finalTokens = afterTokens;

    totalSavedTokens += savedTokens;
    totalDurationMs += durationMs;

    if (savedTokens > topSavingTokens) {
      topSavingTokens = savedTokens;
      topSavingStage = stage.stage;
    }
  });

  return {
    stageCount: stages.length,
    initialTokens,
    finalTokens,
    totalSavedTokens,
    compressionRatioPct: initialTokens > 0
      ? Math.round((Math.max(0, initialTokens - finalTokens) / initialTokens) * 1000) / 10
      : 0,
    totalDurationMs: Math.round(totalDurationMs * 100) / 100,
    topSavingStage,
  };
}
