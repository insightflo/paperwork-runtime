export interface TrimMarkdownOptions {
  maxChars: number;
  preserveHeadings?: boolean;
  priorityHeadingKeywords?: readonly string[];
}

export interface TrimmedMarkdownResult {
  markdown: string;
  keptHeadings: string[];
  omittedHeadings: string[];
  originalChars: number;
  finalChars: number;
  truncated: boolean;
}

interface MarkdownSectionBase {
  index: number;
  heading: string;
  content: string;
  isPreamble: boolean;
}

interface MarkdownSection extends MarkdownSectionBase {
  priority: boolean;
}

const TRUNCATION_MARKER = "\n...[truncated]";

function normalizeLineEndings(markdown: string): string {
  return markdown.replace(/\r\n/g, "\n");
}

function detectMarkdownHeadings(markdown: string): string[] {
  const headings: string[] = [];
  for (const line of markdown.split("\n")) {
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (match) headings.push((match[1] ?? "").trim());
  }
  return headings;
}

function splitMarkdownSections(markdown: string): MarkdownSectionBase[] {
  const headingMatches: Array<{ start: number; heading: string }> = [];
  const headingPattern = /^#{1,6}\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingPattern.exec(markdown)) !== null) {
    headingMatches.push({ start: match.index, heading: (match[1] ?? "").trim() });
  }

  if (headingMatches.length === 0) {
    return markdown.length > 0
      ? [{ index: 0, heading: "", content: markdown, isPreamble: true }]
      : [];
  }

  const sections: MarkdownSectionBase[] = [];
  let index = 0;
  const firstMatch = headingMatches[0];
  if (firstMatch && firstMatch.start > 0) {
    sections.push({
      index,
      heading: "",
      content: markdown.slice(0, firstMatch.start),
      isPreamble: true,
    });
    index += 1;
  }

  for (let matchIndex = 0; matchIndex < headingMatches.length; matchIndex += 1) {
    const current = headingMatches[matchIndex];
    if (!current) continue;
    const next = headingMatches[matchIndex + 1];
    sections.push({
      index,
      heading: current.heading,
      content: markdown.slice(current.start, next?.start ?? markdown.length),
      isPreamble: false,
    });
    index += 1;
  }

  return sections;
}

function applyHeadingPriorities(
  sections: readonly MarkdownSectionBase[],
  priorityHeadingKeywords: readonly string[],
): MarkdownSection[] {
  const keywords = priorityHeadingKeywords.map((keyword) => keyword.toLowerCase());

  return sections.map((section) => {
    const heading = section.heading.toLowerCase();
    return {
      ...section,
      priority: !section.isPreamble && keywords.some((keyword) => heading.includes(keyword)),
    };
  });
}

function buildSelectionOrder(sections: readonly MarkdownSection[]): MarkdownSection[] {
  const prioritySections = sections.filter((section) => section.priority);
  const preambleSections = sections.filter((section) => !section.priority && section.isPreamble);
  const remainingSections = sections.filter((section) => !section.priority && !section.isPreamble);
  return [...prioritySections, ...preambleSections, ...remainingSections];
}

function truncatePrioritySection(section: MarkdownSection, budget: number): string | null {
  if (!Number.isFinite(budget) || budget <= 0) return null;

  const newlineIndex = section.content.indexOf("\n");
  const headingLine = newlineIndex === -1 ? section.content : section.content.slice(0, newlineIndex);
  const body = newlineIndex === -1 ? "" : section.content.slice(newlineIndex + 1);
  const minimum = `${headingLine}${TRUNCATION_MARKER}`;
  if (minimum.length > budget) return null;

  const bodyBudget = Math.floor(budget - minimum.length - 1);
  if (bodyBudget > 0) {
    const bodyPart = body.slice(0, bodyBudget);
    if (bodyPart.length > 0) {
      return `${headingLine}\n${bodyPart}${TRUNCATION_MARKER}`;
    }
  }

  return minimum;
}

function appendOmittedHeadingMarkers(
  markdown: string,
  omittedHeadings: readonly string[],
  maxChars: number,
): string {
  let result = markdown;
  for (const heading of omittedHeadings) {
    const markerLine = `- ${heading} (omitted)`;
    const separator = result.length > 0 && !result.endsWith("\n") ? "\n" : "";
    const addition = `${separator}${markerLine}`;
    if (result.length + addition.length <= maxChars) {
      result += addition;
    }
  }
  return result;
}

export function trimMarkdownBySections(
  markdown: string,
  options: TrimMarkdownOptions,
): TrimmedMarkdownResult {
  const normalized = normalizeLineEndings(markdown);
  const allHeadings = detectMarkdownHeadings(normalized);

  if (options.maxChars <= 0) {
    return {
      markdown: "",
      keptHeadings: [],
      omittedHeadings: allHeadings,
      originalChars: normalized.length,
      finalChars: 0,
      truncated: normalized.length > 0,
    };
  }

  if (normalized.length <= options.maxChars) {
    return {
      markdown: normalized,
      keptHeadings: allHeadings,
      omittedHeadings: [],
      originalChars: normalized.length,
      finalChars: normalized.length,
      truncated: false,
    };
  }

  const sections = applyHeadingPriorities(
    splitMarkdownSections(normalized),
    options.priorityHeadingKeywords ?? [],
  );
  const keptContentByIndex = new Map<number, string>();
  let remainingBudget = options.maxChars;

  for (const section of buildSelectionOrder(sections)) {
    if (section.content.length <= remainingBudget) {
      keptContentByIndex.set(section.index, section.content);
      remainingBudget -= section.content.length;
      continue;
    }

    if (section.priority) {
      const truncatedContent = truncatePrioritySection(section, remainingBudget);
      if (truncatedContent !== null) {
        keptContentByIndex.set(section.index, truncatedContent);
        remainingBudget -= truncatedContent.length;
      }
    }
  }

  const emittedParts: string[] = [];
  const keptHeadings: string[] = [];
  const omittedHeadings: string[] = [];
  for (const section of sections) {
    const emittedContent = keptContentByIndex.get(section.index);
    if (emittedContent !== undefined) {
      emittedParts.push(emittedContent);
      if (!section.isPreamble) keptHeadings.push(section.heading);
    } else if (!section.isPreamble) {
      omittedHeadings.push(section.heading);
    }
  }

  let output = emittedParts.join("");
  if (options.preserveHeadings === true) {
    output = appendOmittedHeadingMarkers(output, omittedHeadings, options.maxChars);
  }

  return {
    markdown: output,
    keptHeadings,
    omittedHeadings,
    originalChars: normalized.length,
    finalChars: output.length,
    truncated: true,
  };
}
