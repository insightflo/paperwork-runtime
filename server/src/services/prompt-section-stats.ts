export type PromptSectionChars = Record<string, number>;

export interface SectionSavingsDelta {
  section: string;
  beforeChars: number;
  afterChars: number;
  savedChars: number;
  reductionPct: number;
}

export interface PromptCompactionReport {
  totalBeforeChars: number;
  totalAfterChars: number;
  totalSavedChars: number;
  totalReductionPct: number;
  estimatedSavedTokens: number;
  sections: SectionSavingsDelta[];
}

function sanitizeSectionChars(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function roundToOneDecimal(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return rounded === 0 ? 0 : rounded;
}

function compareSectionNamesAscending(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function comparePromptSectionSnapshots(
  before: PromptSectionChars,
  after: PromptSectionChars,
): PromptCompactionReport {
  const sectionNames = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
  const sections: SectionSavingsDelta[] = [];
  let totalBeforeChars = 0;
  let totalAfterChars = 0;

  for (const section of sectionNames) {
    const beforeChars = sanitizeSectionChars(before[section]);
    const afterChars = sanitizeSectionChars(after[section]);
    const savedChars = beforeChars - afterChars;
    const reductionPct = beforeChars === 0
      ? 0
      : roundToOneDecimal((savedChars / beforeChars) * 100);

    totalBeforeChars += beforeChars;
    totalAfterChars += afterChars;
    sections.push({
      section,
      beforeChars,
      afterChars,
      savedChars,
      reductionPct,
    });
  }

  sections.sort((left, right) => {
    if (left.savedChars !== right.savedChars) return right.savedChars - left.savedChars;
    return compareSectionNamesAscending(left.section, right.section);
  });

  const totalSavedChars = totalBeforeChars - totalAfterChars;
  const totalReductionPct = totalBeforeChars === 0
    ? 0
    : roundToOneDecimal((totalSavedChars / totalBeforeChars) * 100);

  return {
    totalBeforeChars,
    totalAfterChars,
    totalSavedChars,
    totalReductionPct,
    estimatedSavedTokens: Math.max(0, Math.floor(totalSavedChars / 4)),
    sections,
  };
}
