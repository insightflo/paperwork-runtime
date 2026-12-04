export type ToolContentBlock = Record<string, unknown> & {
  type?: unknown;
  text?: unknown;
  data?: unknown;
  mimeType?: unknown;
};

export type PiToolOutputBudgets = {
  textBytes: number;
  structuredTextBytes: number;
  imageBytes: number;
  detailsTextBytes: number;
};

export const DEFAULT_PI_TOOL_OUTPUT_TEXT_BYTES = 6_000;
export const DEFAULT_PI_TOOL_STRUCTURED_TEXT_BYTES = 6_000;
export const DEFAULT_PI_TOOL_IMAGE_BYTES = 12_000;
export const DEFAULT_PI_TOOL_DETAILS_TEXT_BYTES = 2_000;

const DETAILS_PRESERVED_KEYS = new Set(["fullOutputPath", "full_output_path"]);

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return text.slice(0, end);
}

export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (utf8Bytes(text.slice(mid)) <= maxBytes) high = mid;
    else low = mid + 1;
  }
  let start = low;
  if (
    start > 0 &&
    start < text.length &&
    text.charCodeAt(start) >= 0xdc00 &&
    text.charCodeAt(start) <= 0xdfff &&
    text.charCodeAt(start - 1) >= 0xd800 &&
    text.charCodeAt(start - 1) <= 0xdbff
  ) {
    start += 1;
  }
  return text.slice(start);
}

function truncationMarker(originalBytes: number, omittedBytes: number): string {
  return `\n\n[Paperclip output budget: original ${originalBytes} bytes; omitted ${omittedBytes} bytes from the middle.]\n\n`;
}

export function capUtf8Text(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const originalBytes = utf8Bytes(text);
  if (originalBytes <= maxBytes) return { text, truncated: false };
  if (maxBytes <= 64) {
    return { text: sliceUtf8Head(text, maxBytes), truncated: true };
  }

  let marker = truncationMarker(originalBytes, 0);
  let head = "";
  let tail = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const available = Math.max(0, maxBytes - utf8Bytes(marker));
    const headBytes = Math.floor(available * 0.6);
    const tailBytes = Math.max(0, available - headBytes);
    head = sliceUtf8Head(text, headBytes);
    tail = sliceUtf8Tail(text, tailBytes);
    const omittedBytes = Math.max(0, originalBytes - utf8Bytes(head) - utf8Bytes(tail));
    const nextMarker = truncationMarker(originalBytes, omittedBytes);
    if (nextMarker === marker) break;
    marker = nextMarker;
  }
  const finalAvailable = Math.max(0, maxBytes - utf8Bytes(marker));
  const finalHeadBytes = Math.floor(finalAvailable * 0.6);
  head = sliceUtf8Head(text, finalHeadBytes);
  tail = sliceUtf8Tail(text, Math.max(0, finalAvailable - finalHeadBytes));
  return { text: `${head}${marker}${tail}`, truncated: true };
}

function imageOmissionNote(mimeType: unknown, dataBytes: number): string {
  const mime = typeof mimeType === "string" && mimeType.trim().length > 0 ? mimeType : "unknown mime type";
  return `[Paperclip output budget] omitted ${dataBytes} bytes of inline image data (${mime}). The file remains available on disk; inspect metadata or create a smaller crop if visual inspection is required.`;
}

export function capContentBlock(block: unknown, budgets: PiToolOutputBudgets): { block: unknown; changed: boolean } {
  if (typeof block !== "object" || block === null || Array.isArray(block)) {
    return { block, changed: false };
  }
  const record = block as ToolContentBlock;
  if (record.type === "text" && typeof record.text === "string") {
    const capped = capUtf8Text(record.text, budgets.textBytes);
    if (!capped.truncated) return { block, changed: false };
    return { block: { ...record, text: capped.text }, changed: true };
  }
  if (record.type === "image" && typeof record.data === "string") {
    const dataBytes = utf8Bytes(record.data);
    if (dataBytes <= budgets.imageBytes) return { block, changed: false };
    return {
      block: { type: "text", text: imageOmissionNote(record.mimeType, dataBytes) },
      changed: true,
    };
  }
  return { block, changed: false };
}

export function capStructuredValue(
  value: unknown,
  budgets: PiToolOutputBudgets,
  depth = 0,
  options?: { preserveKeys?: ReadonlySet<string>; textLimitBytes?: number },
): unknown {
  const textLimit = options?.textLimitBytes ?? budgets.structuredTextBytes;
  if (typeof value === "string") return capUtf8Text(value, textLimit).text;
  if (depth >= 8) return "[Paperclip output budget: omitted deeply nested value]";
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const capped = capStructuredValue(entry, budgets, depth + 1, options);
      if (capped !== entry) changed = true;
      return capped;
    });
    return changed ? next : value;
  }
  if (typeof value !== "object" || value === null) return value;

  const record = value as Record<string, unknown>;
  const preserveInlineImageData = record.type === "image" && typeof record.data === "string";
  if (preserveInlineImageData) {
    const dataBytes = utf8Bytes(record.data as string);
    if (dataBytes > budgets.imageBytes) return imageOmissionNote(record.mimeType, dataBytes);
  }
  let changed = false;
  const entries = Object.entries(record).map(([key, entry]) => {
    const preservePath =
      options?.preserveKeys?.has(key) === true &&
      typeof entry === "string" &&
      utf8Bytes(entry) <= 4096;
    const capped = (key === "data" && preserveInlineImageData) || preservePath
      ? entry
      : capStructuredValue(entry, budgets, depth + 1, options);
    if (capped !== entry) changed = true;
    return [key, capped] as const;
  });
  const next = Object.fromEntries(entries);
  if (changed && typeof record.output === "string" && next.output !== record.output && typeof next.truncated === "boolean") {
    next.truncated = true;
  }
  return changed ? next : value;
}

export function capDetailsValue(value: unknown, budgets: PiToolOutputBudgets): unknown {
  const capped = capStructuredValue(value, budgets, 0, {
    preserveKeys: DETAILS_PRESERVED_KEYS,
    textLimitBytes: budgets.detailsTextBytes,
  });
  if (
    capped !== value &&
    capped !== null &&
    typeof capped === "object" &&
    !Array.isArray(capped) &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  ) {
    const origRec = value as Record<string, unknown>;
    const nextRec = capped as Record<string, unknown>;
    const origTrunc = origRec.truncation;
    const nextTrunc = nextRec.truncation;
    if (
      origTrunc &&
      typeof origTrunc === "object" &&
      !Array.isArray(origTrunc) &&
      nextTrunc &&
      typeof nextTrunc === "object" &&
      !Array.isArray(nextTrunc) &&
      (origTrunc as Record<string, unknown>).content !== (nextTrunc as Record<string, unknown>).content
    ) {
      return {
        ...nextRec,
        truncation: {
          ...(nextTrunc as Record<string, unknown>),
          truncated: true,
        },
      };
    }
  }
  return capped;
}
