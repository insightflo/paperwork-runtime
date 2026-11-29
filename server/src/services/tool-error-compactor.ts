export interface CompactErrorOptions {
  maxStackFrames?: number;
  maxChars?: number;
  stripNodeModulesFrames?: boolean;
}

export interface CompactedErrorResult {
  text: string;
  keptFrames: number;
  omittedFrames: number;
  truncated: boolean;
}

const DEFAULT_MAX_STACK_FRAMES = 5;
const DEFAULT_MAX_CHARS = 1200;
const MIN_MAX_CHARS = 16;
const TRUNCATION_SUFFIX = "\n...[truncated]";
const TRUNCATION_SUFFIX_LENGTH = 15;
const STACK_FRAME_PATTERN = /^\s+at\s+/;

function normalizeMaxStackFrames(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_STACK_FRAMES;
  return Math.max(0, Math.floor(value));
}

function normalizeMaxChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_CHARS;
  return Math.max(MIN_MAX_CHARS, Math.floor(value));
}

function shouldStripFrame(line: string, stripNodeModulesFrames: boolean): boolean {
  if (!stripNodeModulesFrames) return false;
  return line.includes("node_modules/") || line.includes("node:internal/");
}

function truncateToMaxChars(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars < TRUNCATION_SUFFIX_LENGTH) return { text: text.slice(0, Math.max(0, maxChars)), truncated: true };
  return {
    text: `${text.slice(0, maxChars - TRUNCATION_SUFFIX_LENGTH)}${TRUNCATION_SUFFIX}`,
    truncated: true,
  };
}

export function compactToolErrorOutput(
  rawError: string,
  options: CompactErrorOptions = {},
): CompactedErrorResult {
  const maxStackFrames = normalizeMaxStackFrames(options.maxStackFrames);
  const maxChars = normalizeMaxChars(options.maxChars);
  const stripNodeModulesFrames = options.stripNodeModulesFrames !== false;
  const normalizedError = rawError.replace(/\r\n/g, "\n");
  const outputLines: string[] = [];
  let keptFrames = 0;
  let omittedFrames = 0;

  for (const line of normalizedError.split("\n")) {
    if (!STACK_FRAME_PATTERN.test(line)) {
      outputLines.push(line);
      continue;
    }

    if (shouldStripFrame(line, stripNodeModulesFrames)) {
      omittedFrames += 1;
      continue;
    }

    if (keptFrames >= maxStackFrames) {
      omittedFrames += 1;
      continue;
    }

    keptFrames += 1;
    outputLines.push(line);
  }

  const bodyText = outputLines.join("\n");
  const omittedFramesLine = omittedFrames > 0 ? `  ... (${omittedFrames} stack frames omitted)` : "";
  const summary = omittedFramesLine === "" ? "" : `${bodyText.length === 0 ? "" : "\n"}${omittedFramesLine}`;
  // 생략 프레임 요약 공간을 먼저 확보해 maxChars 절단이 그 요약을 지우지 못하게 한다.
  const truncationResult = truncateToMaxChars(bodyText, Math.max(0, maxChars - summary.length));

  return {
    text: `${truncationResult.text}${summary}`,
    keptFrames,
    omittedFrames,
    truncated: truncationResult.truncated,
  };
}
