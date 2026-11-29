export interface CompressionEvent {
  passName: string;
  beforeChars: number;
  afterChars: number;
}

export interface CompressionStatsReport {
  passCount: number;
  totalBeforeChars: number;
  totalAfterChars: number;
  netSavedChars: number;
  overallReductionPct: number;
  effectivePassCount: number;
  bestPass: string | null;
}

function sanitizeCharCount(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function aggregatePromptCompressionStats(
  events: readonly CompressionEvent[],
): CompressionStatsReport {
  let totalBeforeChars = 0;
  let totalAfterChars = 0;
  let effectivePassCount = 0;
  const savedCharsByPass = new Map<string, number>();

  for (const event of events) {
    const beforeChars = sanitizeCharCount(event.beforeChars);
    const afterChars = sanitizeCharCount(event.afterChars);
    const savedChars = Math.max(0, beforeChars - afterChars);

    totalBeforeChars += beforeChars;
    totalAfterChars += afterChars;
    if (savedChars > 0) effectivePassCount += 1;
    savedCharsByPass.set(
      event.passName,
      (savedCharsByPass.get(event.passName) ?? 0) + savedChars,
    );
  }

  const netSavedChars = Math.max(0, totalBeforeChars - totalAfterChars);
  const overallReductionPct = totalBeforeChars > 0
    ? Math.round((netSavedChars / totalBeforeChars) * 1000) / 10
    : 0;

  let bestPass: string | null = null;
  let bestPassSavedChars = 0;
  for (const [passName, savedChars] of savedCharsByPass) {
    if (savedChars <= 0) continue;
    if (
      bestPass === null
      || savedChars > bestPassSavedChars
      || (savedChars === bestPassSavedChars && passName < bestPass)
    ) {
      bestPass = passName;
      bestPassSavedChars = savedChars;
    }
  }

  return {
    passCount: events.length,
    totalBeforeChars,
    totalAfterChars,
    netSavedChars,
    overallReductionPct,
    effectivePassCount,
    bestPass,
  };
}
