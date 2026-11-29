export type RedactBase64Options = {
  minBlobChars?: number;
  redactDataUris?: boolean;
};

export type RedactBase64Result = {
  text: string;
  dataUrisRedacted: number;
  rawBlobsRedacted: number;
  charsSaved: number;
};

type TextSpan = {
  start: number;
  end: number;
};

const DEFAULT_MIN_BLOB_CHARS = 128;
const MIN_BLOB_CHARS_FLOOR = 32;
const DATA_URI_PATTERN = /data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/=_-]+)/g;
const BASE64_RUN_PATTERN = /[A-Za-z0-9+/=]+/g;
const BASE64_SIGNAL_PATTERN = /[0-9+/=]/;

function normalizeMinBlobChars(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MIN_BLOB_CHARS;
  if (!Number.isFinite(value) || value < MIN_BLOB_CHARS_FLOOR) return MIN_BLOB_CHARS_FLOOR;
  return value;
}

function collectDataUriPayloadSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  DATA_URI_PATTERN.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = DATA_URI_PATTERN.exec(text)) !== null) {
    const mimeType = match[1];
    const payload = match[2];
    const payloadStart = match.index + `data:${mimeType};base64,`.length;
    spans.push({ start: payloadStart, end: payloadStart + payload.length });
  }

  return spans;
}

function overlapsSpan(start: number, end: number, spans: TextSpan[]): boolean {
  return spans.some((span) => start < span.end && span.start < end);
}

function isInsideOmittedMarker(text: string, start: number): boolean {
  const lastOpenBracket = text.lastIndexOf("[", start);
  if (lastOpenBracket === -1) return false;

  const lastCloseBracket = text.lastIndexOf("]", start);
  if (lastCloseBracket > lastOpenBracket) return false;

  return (
    text.startsWith("[omitted:", lastOpenBracket) ||
    text.startsWith("[base64-omitted:", lastOpenBracket)
  );
}

function redactRawBase64Runs(
  text: string,
  minBlobChars: number,
  excludedSpans: TextSpan[],
): { text: string; rawBlobsRedacted: number } {
  BASE64_RUN_PATTERN.lastIndex = 0;

  let redactedText = "";
  let cursor = 0;
  let rawBlobsRedacted = 0;
  let match: RegExpExecArray | null;

  while ((match = BASE64_RUN_PATTERN.exec(text)) !== null) {
    const blob = match[0];
    const start = match.index;
    const end = start + blob.length;
    const shouldRedact =
      blob.length >= minBlobChars &&
      BASE64_SIGNAL_PATTERN.test(blob) &&
      !overlapsSpan(start, end, excludedSpans) &&
      !isInsideOmittedMarker(text, start);

    if (!shouldRedact) continue;

    redactedText += text.slice(cursor, start);
    redactedText += `[base64-omitted:${blob.length}chars]`;
    cursor = end;
    rawBlobsRedacted += 1;
  }

  if (rawBlobsRedacted === 0) {
    return { text, rawBlobsRedacted };
  }

  redactedText += text.slice(cursor);
  return { text: redactedText, rawBlobsRedacted };
}

export function redactLargeBase64Blobs(
  input: string,
  options?: RedactBase64Options,
): RedactBase64Result {
  const minBlobChars = normalizeMinBlobChars(options?.minBlobChars);
  const redactDataUris = options?.redactDataUris ?? true;
  let text = input;
  let dataUrisRedacted = 0;

  if (redactDataUris) {
    DATA_URI_PATTERN.lastIndex = 0;
    text = text.replace(DATA_URI_PATTERN, (fullMatch, mimeType: string, payload: string) => {
      if (payload.length < minBlobChars) return fullMatch;
      dataUrisRedacted += 1;
      return `data:${mimeType};base64,[omitted:${payload.length}chars]`;
    });
  }

  const dataUriPayloadSpans = collectDataUriPayloadSpans(text);
  const rawResult = redactRawBase64Runs(text, minBlobChars, dataUriPayloadSpans);
  text = rawResult.text;

  return {
    text,
    dataUrisRedacted,
    rawBlobsRedacted: rawResult.rawBlobsRedacted,
    charsSaved: Math.max(0, input.length - text.length),
  };
}
