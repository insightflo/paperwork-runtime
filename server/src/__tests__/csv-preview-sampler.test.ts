import { describe, expect, it } from "vitest";
import { sampleCsvPreview } from "../services/csv-preview-sampler.js";

function dataRows(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index + 1},value-${index + 1}`);
}

function csvWithHeader(rowCount: number): string {
  return ["name,value", ...dataRows("row", rowCount)].join("\n");
}

describe("sampleCsvPreview", () => {
  it("handles empty input without inventing rows", () => {
    expect(sampleCsvPreview("")).toEqual({
      text: "",
      totalDataRows: 0,
      keptDataRows: 0,
      omittedDataRows: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("returns a small CSV unchanged with all data rows counted", () => {
    const input = csvWithHeader(3);
    const result = sampleCsvPreview(input);

    expect(result).toEqual({
      text: input,
      totalDataRows: 3,
      keptDataRows: 3,
      omittedDataRows: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("samples a large CSV while preserving the header, head rows, and tail rows", () => {
    const rows = dataRows("row", 40);
    const input = ["name,value", ...rows].join("\n");
    const expectedText = [
      "name,value",
      ...rows.slice(0, 15),
      "... (20 rows omitted)",
      ...rows.slice(-5),
    ].join("\n");

    const result = sampleCsvPreview(input);

    expect(result.text).toBe(expectedText);
    expect(result.totalDataRows).toBe(40);
    expect(result.keptDataRows).toBe(20);
    expect(result.omittedDataRows).toBe(20);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(input.length - expectedText.length);
  });

  it("treats the first line as data when hasHeader is false", () => {
    const rows = dataRows("row", 5);
    const input = rows.join("\n");
    const expectedText = [
      "row-1,value-1",
      "row-2,value-2",
      "... (1 row omitted)",
      "row-4,value-4",
      "row-5,value-5",
    ].join("\n");

    const result = sampleCsvPreview(input, {
      maxDataRows: 4,
      headRows: 2,
      tailRows: 2,
      hasHeader: false,
    });

    expect(result.text).toBe(expectedText);
    expect(result.totalDataRows).toBe(5);
    expect(result.keptDataRows).toBe(4);
    expect(result.omittedDataRows).toBe(1);
    expect(result.truncated).toBe(true);
  });

  it("uses singular for one omitted row and plural for multiple omitted rows", () => {
    const singularInput = csvWithHeader(5);
    const singularResult = sampleCsvPreview(singularInput, {
      maxDataRows: 4,
      headRows: 2,
      tailRows: 2,
    });

    expect(singularResult.text).toBe([
      "name,value",
      "row-1,value-1",
      "row-2,value-2",
      "... (1 row omitted)",
      "row-4,value-4",
      "row-5,value-5",
    ].join("\n"));
    expect(singularResult.omittedDataRows).toBe(1);

    const pluralInput = csvWithHeader(6);
    const pluralResult = sampleCsvPreview(pluralInput, {
      maxDataRows: 4,
      headRows: 2,
      tailRows: 2,
    });

    expect(pluralResult.text).toContain("... (2 rows omitted)");
    expect(pluralResult.omittedDataRows).toBe(2);
  });

  it("normalizes CRLF line endings and drops one trailing empty line", () => {
    const logicalLines = ["name,value", "1,one", "2,two"];
    const input = `${logicalLines.join("\r\n")}\r\n`;
    const expectedText = logicalLines.join("\n");

    const result = sampleCsvPreview(input);

    expect(result.text).toBe(expectedText);
    expect(result.text).not.toContain("\r");
    expect(result.totalDataRows).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.charsSaved).toBe(input.length - expectedText.length);
  });

  it("sanitizes negative, NaN, and infinite row count options", () => {
    const input = csvWithHeader(10);

    const negativeResult = sampleCsvPreview(input, {
      maxDataRows: 4,
      headRows: -2,
      tailRows: -1,
    });

    expect(negativeResult.text).toBe([
      "name,value",
      "... (10 rows omitted)",
    ].join("\n"));
    expect(negativeResult.keptDataRows).toBe(0);
    expect(negativeResult.omittedDataRows).toBe(10);

    const negativeMaxResult = sampleCsvPreview(input, { maxDataRows: -1 });

    expect(negativeMaxResult.text).toBe([
      "name,value",
      "... (10 rows omitted)",
    ].join("\n"));
    expect(negativeMaxResult.keptDataRows).toBe(0);

    const largeRows = dataRows("row", 40);
    const largeInput = ["name,value", ...largeRows].join("\n");
    const fallbackResult = sampleCsvPreview(largeInput, {
      maxDataRows: 30,
      headRows: Number.NaN,
      tailRows: Number.POSITIVE_INFINITY,
    });

    expect(fallbackResult.text).toBe([
      "name,value",
      ...largeRows.slice(0, 15),
      "... (20 rows omitted)",
      ...largeRows.slice(-5),
    ].join("\n"));
    expect(fallbackResult.keptDataRows).toBe(20);
    expect(fallbackResult.omittedDataRows).toBe(20);

    const infiniteMaxResult = sampleCsvPreview(input, {
      maxDataRows: Number.POSITIVE_INFINITY,
    });

    expect(infiniteMaxResult.text).toBe(input);
    expect(infiniteMaxResult.truncated).toBe(false);
  });
});
