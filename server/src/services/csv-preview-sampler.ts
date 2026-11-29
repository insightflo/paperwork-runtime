export type CsvPreviewOptions = {
  maxDataRows?: number;
  headRows?: number;
  tailRows?: number;
  hasHeader?: boolean;
};

export type CsvPreviewResult = {
  text: string;
  totalDataRows: number;
  keptDataRows: number;
  omittedDataRows: number;
  truncated: boolean;
  charsSaved: number;
};

const DEFAULT_MAX_DATA_ROWS = 30;
const DEFAULT_HEAD_ROWS = 15;
const DEFAULT_TAIL_ROWS = 5;

function sanitizeRowCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)));
}

function splitNormalizedLines(csv: string): string[] {
  const lines = csv.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function omittedRowsMarker(omittedDataRows: number): string {
  return omittedDataRows === 1
    ? "... (1 row omitted)"
    : `... (${omittedDataRows} rows omitted)`;
}

function clampHeadAndTail(
  totalDataRows: number,
  maxDataRows: number,
  headRows: number,
  tailRows: number,
): { head: number; tail: number } {
  let head = Math.min(headRows, totalDataRows);
  let tail = Math.min(tailRows, Math.max(0, totalDataRows - head));
  const maxKeptRows = Math.max(0, Math.min(maxDataRows, totalDataRows - 1));

  if (head + tail > maxKeptRows) {
    head = Math.min(head, maxKeptRows);
    tail = Math.min(tail, Math.max(0, maxKeptRows - head));
  }

  return { head, tail };
}

export function sampleCsvPreview(
  rawCsv: string,
  options?: CsvPreviewOptions,
): CsvPreviewResult {
  const normalizedCsv = rawCsv.replace(/\r\n/g, "\n");
  const lines = splitNormalizedLines(normalizedCsv);
  const maxDataRows = sanitizeRowCount(options?.maxDataRows, DEFAULT_MAX_DATA_ROWS);
  const headRows = sanitizeRowCount(options?.headRows, DEFAULT_HEAD_ROWS);
  const tailRows = sanitizeRowCount(options?.tailRows, DEFAULT_TAIL_ROWS);
  const hasHeader = options?.hasHeader ?? true;
  const header = hasHeader && lines.length > 0 ? lines[0] ?? "" : null;
  const dataRows = header === null ? lines : lines.slice(1);
  const totalDataRows = dataRows.length;

  if (totalDataRows <= maxDataRows) {
    const text = lines.join("\n");
    return {
      text,
      totalDataRows,
      keptDataRows: totalDataRows,
      omittedDataRows: 0,
      truncated: false,
      charsSaved: Math.max(0, rawCsv.length - text.length),
    };
  }

  const { head, tail } = clampHeadAndTail(
    totalDataRows,
    maxDataRows,
    headRows,
    tailRows,
  );
  const headDataRows = dataRows.slice(0, head);
  const tailDataRows = tail === 0 ? [] : dataRows.slice(totalDataRows - tail);
  const keptDataRows = headDataRows.length + tailDataRows.length;
  const omittedDataRows = totalDataRows - keptDataRows;
  const sampledLines: string[] = [];

  if (header !== null) sampledLines.push(header);
  sampledLines.push(...headDataRows);
  sampledLines.push(omittedRowsMarker(omittedDataRows));
  sampledLines.push(...tailDataRows);

  const text = sampledLines.join("\n");
  return {
    text,
    totalDataRows,
    keptDataRows,
    omittedDataRows,
    truncated: true,
    charsSaved: Math.max(0, rawCsv.length - text.length),
  };
}
