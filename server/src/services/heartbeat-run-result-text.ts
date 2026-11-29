import { compactPromptFooter } from "./prompt-footer-compactor.js";
import { compactToolErrorOutput } from "./tool-error-compactor.js";

export const RUN_RESULT_COMPACTION_MIN_CHARS = 20_000;

export interface RunResultTextCompactionResult {
  text: string;
  compacted: boolean;
  originalChars: number;
  compactedChars: number;
  charsSaved: number;
  duplicateLinesRemoved: number;
  keptFrames: number;
  omittedFrames: number;
  truncated: boolean;
}

export function compactRunResultTextForHotPath(text: string): RunResultTextCompactionResult {
  const originalChars = text.length;
  if (originalChars <= RUN_RESULT_COMPACTION_MIN_CHARS) {
    return {
      text,
      compacted: false,
      originalChars,
      compactedChars: originalChars,
      charsSaved: 0,
      duplicateLinesRemoved: 0,
      keptFrames: 0,
      omittedFrames: 0,
      truncated: false,
    };
  }

  const footerCompaction = compactPromptFooter(text, {
    stripDuplicateBlankLines: true,
    collapseRepeatedLines: true,
  });
  const errorCompaction = compactToolErrorOutput(footerCompaction.text, {
    maxChars: footerCompaction.text.length + 1_024,
    maxStackFrames: 12,
    stripNodeModulesFrames: true,
  });

  return {
    text: errorCompaction.text,
    compacted: errorCompaction.text !== text,
    originalChars,
    compactedChars: errorCompaction.text.length,
    charsSaved: Math.max(0, originalChars - errorCompaction.text.length),
    duplicateLinesRemoved: footerCompaction.duplicateLinesRemoved,
    keptFrames: errorCompaction.keptFrames,
    omittedFrames: errorCompaction.omittedFrames,
    truncated: errorCompaction.truncated,
  };
}

export function stringifyRunResultJson(value: unknown): string {
  if (value === null || value === undefined) return "";
  const serialized = typeof value === "string" ? value : serializeRunResultValue(value);
  return compactRunResultTextForHotPath(serialized).text;
}

function serializeRunResultValue(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : String(value);
  } catch {
    return String(value);
  }
}
