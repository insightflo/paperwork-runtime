export type StripHtmlOptions = {
  dropNonContentBlocks?: boolean;
  collapseWhitespace?: boolean;
};

export type StripHtmlResult = {
  text: string;
  blocksRemoved: number;
  tagsRemoved: number;
  charsSaved: number;
};

const NON_CONTENT_BLOCK_PATTERN = /<!--[\s\S]*?-->|<(script|style|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi;
const BLOCK_LEVEL_TAG_PATTERN = /<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6])\s*>/gi;
const ANY_TAG_PATTERN = /<[^>]+>/g;

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  "#39": "'",
  apos: "'",
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (match) => {
    const entity = match.slice(1, -1);
    return HTML_ENTITIES[entity] ?? match;
  });
}

function collapseWhitespacePerLine(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripHtmlToCompactText(
  rawHtml: string,
  options?: StripHtmlOptions,
): StripHtmlResult {
  const dropNonContentBlocks = options?.dropNonContentBlocks ?? true;
  const collapseWhitespace = options?.collapseWhitespace ?? true;

  let text = rawHtml.replace(/\r\n/g, "\n");
  let blocksRemoved = 0;
  let tagsRemoved = 0;

  if (dropNonContentBlocks) {
    text = text.replace(NON_CONTENT_BLOCK_PATTERN, () => {
      blocksRemoved += 1;
      return "";
    });
  }

  text = text.replace(BLOCK_LEVEL_TAG_PATTERN, () => {
    tagsRemoved += 1;
    return "\n";
  });

  text = text.replace(ANY_TAG_PATTERN, () => {
    tagsRemoved += 1;
    return "";
  });

  text = decodeHtmlEntities(text);

  if (collapseWhitespace) {
    text = collapseWhitespacePerLine(text);
  }

  return {
    text,
    blocksRemoved,
    tagsRemoved,
    charsSaved: Math.max(0, rawHtml.length - text.length),
  };
}
