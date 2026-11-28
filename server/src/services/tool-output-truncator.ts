export interface TruncateToolOutputOptions {
  maxChars: number;
  headRatio?: number;
  markerTemplate?: string;
}

export interface TruncatedToolOutput {
  text: string;
  truncated: boolean;
  originalChars: number;
  keptChars: number;
  omittedChars: number;
}

const DEFAULT_HEAD_RATIO = 0.6;
const DEFAULT_MARKER_TEMPLATE = "\n...[omitted {omitted} chars]...\n";
const OMITTED_PLACEHOLDER = "{omitted}";
const MAX_MARKER_RESOLUTION_PASSES = 16;

function clampHeadRatio(headRatio: number | undefined): number {
  const ratio = headRatio ?? DEFAULT_HEAD_RATIO;
  if (ratio < 0) return 0;
  if (ratio > 1) return 1;
  return ratio;
}

function renderMarker(markerTemplate: string, omittedChars: number): string {
  return markerTemplate.split(OMITTED_PLACEHOLDER).join(String(omittedChars));
}

function resolveMarker(markerTemplate: string, originalChars: number, maxChars: number): string {
  let omittedChars = Math.max(0, originalChars - maxChars);
  let marker = renderMarker(markerTemplate, omittedChars);

  for (let pass = 0; pass < MAX_MARKER_RESOLUTION_PASSES; pass += 1) {
    const nextOmittedChars = originalChars - maxChars + marker.length;
    const nextMarker = renderMarker(markerTemplate, nextOmittedChars);
    if (nextOmittedChars === omittedChars && nextMarker === marker) return marker;
    omittedChars = nextOmittedChars;
    marker = nextMarker;
  }

  return marker;
}

export function truncateToolOutput(
  raw: string,
  options: TruncateToolOutputOptions,
): TruncatedToolOutput {
  if (options.maxChars <= 0) {
    return {
      text: "",
      truncated: raw.length > 0,
      originalChars: raw.length,
      keptChars: 0,
      omittedChars: raw.length,
    };
  }

  if (raw.length <= options.maxChars) {
    return {
      text: raw,
      truncated: false,
      originalChars: raw.length,
      keptChars: raw.length,
      omittedChars: 0,
    };
  }

  const headRatio = clampHeadRatio(options.headRatio);
  const markerTemplate = options.markerTemplate ?? DEFAULT_MARKER_TEMPLATE;
  const marker = resolveMarker(markerTemplate, raw.length, options.maxChars);

  if (marker.length >= options.maxChars) {
    return {
      text: raw.slice(0, options.maxChars),
      truncated: true,
      originalChars: raw.length,
      keptChars: options.maxChars,
      omittedChars: raw.length - options.maxChars,
    };
  }

  const budget = options.maxChars - marker.length;
  const headLen = Math.floor(budget * headRatio);
  const tailLen = budget - headLen;
  const keptChars = headLen + tailLen;
  const omittedChars = raw.length - keptChars;
  const finalMarker = renderMarker(markerTemplate, omittedChars);
  const tail = tailLen > 0 ? raw.slice(raw.length - tailLen) : "";

  return {
    text: raw.slice(0, headLen) + finalMarker + tail,
    truncated: true,
    originalChars: raw.length,
    keptChars,
    omittedChars,
  };
}
