export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 6000;

export interface ToolOutputTruncateResult {
  text: string;
  truncated: boolean;
  originalChars: number;
  omittedChars: number;
}

const MIN_MAX_TOOL_OUTPUT_CHARS = 120;
const DEFAULT_HEAD_RATIO = 0.35;
const MIN_HEAD_RATIO = 0.1;
const MAX_HEAD_RATIO = 0.8;

export function truncateToolOutput(
  output: string,
  opts: { maxChars?: number; headRatio?: number } = {},
): ToolOutputTruncateResult {
  const maxChars = normalizeMaxChars(opts.maxChars);
  const originalChars = output.length;
  if (originalChars <= maxChars) {
    return {
      text: output,
      truncated: false,
      originalChars,
      omittedChars: 0,
    };
  }

  const headRatio = normalizeHeadRatio(opts.headRatio);
  const omittedChars = resolveOmittedChars(originalChars, maxChars);
  const marker = truncationMarker(omittedChars);
  const contentChars = maxChars - marker.length;

  let headChars = Math.floor(contentChars * headRatio);
  let tailChars = contentChars - headChars;
  if (headChars === 0) {
    headChars = 1;
    tailChars = contentChars - headChars;
  }
  if (tailChars === 0) {
    tailChars = 1;
    headChars = contentChars - tailChars;
  }

  const head = output.slice(0, headChars);
  const tail = output.slice(originalChars - tailChars);
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    originalChars,
    omittedChars,
  };
}

function normalizeMaxChars(maxChars: number | undefined) {
  if (typeof maxChars !== "number" || !Number.isFinite(maxChars)) {
    return DEFAULT_MAX_TOOL_OUTPUT_CHARS;
  }
  return Math.max(MIN_MAX_TOOL_OUTPUT_CHARS, Math.floor(maxChars));
}

function normalizeHeadRatio(headRatio: number | undefined) {
  if (typeof headRatio !== "number" || !Number.isFinite(headRatio)) {
    return DEFAULT_HEAD_RATIO;
  }
  return Math.min(MAX_HEAD_RATIO, Math.max(MIN_HEAD_RATIO, headRatio));
}

function resolveOmittedChars(originalChars: number, maxChars: number) {
  let omittedChars = 0;
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const contentChars = maxChars - truncationMarker(omittedChars).length;
    const nextOmittedChars = originalChars - contentChars;
    if (nextOmittedChars === omittedChars) return omittedChars;
    omittedChars = nextOmittedChars;
  }
  return omittedChars;
}

function truncationMarker(omittedChars: number) {
  return `\n... [truncated ${omittedChars} chars] ...\n`;
}
