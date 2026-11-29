import { createHash } from "node:crypto";

export interface PromptTemplateFingerprint {
  hash: string;
  placeholderCount: number;
  normalizedChars: number;
}

const PROMPT_PLACEHOLDER_PATTERN = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g;

function normalizePromptTemplate(template: string): string {
  return template
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}

export function fingerprintPromptTemplate(template: string): PromptTemplateFingerprint {
  const normalized = normalizePromptTemplate(template);
  const hash = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);

  return {
    hash,
    placeholderCount: normalized.match(PROMPT_PLACEHOLDER_PATTERN)?.length ?? 0,
    normalizedChars: normalized.length,
  };
}
