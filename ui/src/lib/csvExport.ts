export type CsvCellValue = string | number | boolean | null | undefined;

export const UTF8_BOM = "\uFEFF";

const FORMULA_INJECTION_RE = /^[=+\-@\t\r]/;
const RFC4180_NEEDS_QUOTING_RE = /[",\r\n]/;

/**
 * Neutralizes spreadsheet formula injection (CSV/DDE injection) by prefixing
 * values starting with =, +, -, @, tab, or carriage return with a single quote.
 */
export function sanitizeCsvCell(value: CsvCellValue): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  return FORMULA_INJECTION_RE.test(raw) ? `'${raw}` : raw;
}

/**
 * Applies formula-injection neutralization and RFC 4180 CSV field escaping.
 */
export function escapeCsvCell(value: CsvCellValue): string {
  const safe = sanitizeCsvCell(value);
  if (!RFC4180_NEEDS_QUOTING_RE.test(safe)) return safe;
  return `"${safe.replaceAll('"', '""')}"`;
}

export interface SerializeCsvOptions {
  /** Include UTF-8 BOM so Excel opens non-ASCII text cleanly. Defaults to true. */
  bom?: boolean;
}

/**
 * Serializes headers and rows into an RFC 4180 CSV string (CRLF line endings)
 * with UTF-8 BOM and spreadsheet formula-injection protection.
 */
export function serializeCsv(
  headers: readonly string[],
  rows: readonly (readonly CsvCellValue[])[],
  options: SerializeCsvOptions = {},
): string {
  const includeBom = options.bom ?? true;
  const lines = [
    headers.map((cell) => escapeCsvCell(cell)).join(","),
    ...rows.map((row) => row.map((cell) => escapeCsvCell(cell)).join(",")),
  ];
  const body = lines.join("\r\n");
  return includeBom ? `${UTF8_BOM}${body}` : body;
}

function normalizeCsvFilename(filename: string): string {
  const cleaned = filename.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const base = cleaned || "export";
  return base.toLowerCase().endsWith(".csv") ? base : `${base}.csv`;
}

/**
 * Creates a UTF-8 CSV Blob and triggers a browser file download.
 */
export function downloadCsv(
  filename: string,
  headers: readonly string[],
  rows: readonly (readonly CsvCellValue[])[],
): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return;
  }
  const csv = serializeCsv(headers, rows, { bom: true });
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = normalizeCsvFilename(filename);
  anchor.style.display = "none";
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
  }
}
