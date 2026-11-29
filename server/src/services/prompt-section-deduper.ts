export interface PromptSection {
  id: string;
  heading: string;
  body: string;
}

export interface DedupSectionsOptions {
  keepPolicy?: "first" | "last";
  caseInsensitiveHeading?: boolean;
}

export interface DedupSectionsResult {
  kept: PromptSection[];
  droppedIds: string[];
  duplicateCount: number;
  savedChars: number;
}

function collapseSpaces(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function normalizeSectionKey(section: PromptSection, caseInsensitiveHeading: boolean): string {
  const heading = collapseSpaces(section.heading);
  const normalizedHeading = caseInsensitiveHeading ? heading.toLowerCase() : heading;
  return `${normalizedHeading}\0${collapseSpaces(section.body)}`;
}

export function dedupPromptSections(
  sections: readonly PromptSection[],
  options: DedupSectionsOptions = {},
): DedupSectionsResult {
  const keepPolicy = options.keepPolicy ?? "first";
  const caseInsensitiveHeading = options.caseInsensitiveHeading !== false;
  const normalizedKeys = sections.map((section) => normalizeSectionKey(section, caseInsensitiveHeading));
  const keepIndexByKey = new Map<string, number>();

  normalizedKeys.forEach((key, index) => {
    if (keepPolicy === "last" || !keepIndexByKey.has(key)) {
      keepIndexByKey.set(key, index);
    }
  });

  const kept: PromptSection[] = [];
  const droppedIds: string[] = [];
  let savedChars = 0;

  sections.forEach((section, index) => {
    if (keepIndexByKey.get(normalizedKeys[index]) === index) {
      kept.push(section);
      return;
    }

    droppedIds.push(section.id);
    savedChars += section.heading.length + section.body.length;
  });

  return {
    kept,
    droppedIds,
    duplicateCount: droppedIds.length,
    savedChars,
  };
}
