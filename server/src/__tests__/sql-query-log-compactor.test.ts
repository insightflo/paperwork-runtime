import { describe, expect, it } from "vitest";
import { compactSqlForLog } from "../services/sql-query-log-compactor.js";

const INVALID_LIMIT_VALUES = [
  -1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

describe("compactSqlForLog", () => {
  it("collapses whitespace in simple short SQL and trims the result", () => {
    const rawSql = "  SELECT   *\n\tFROM users\r\nWHERE active = 1  ";
    const expectedSql = "SELECT * FROM users WHERE active = 1";

    const result = compactSqlForLog(rawSql);

    expect(result).toEqual({
      sql: expectedSql,
      inListsCompacted: 0,
      literalsTruncated: 0,
      truncated: false,
      charsSaved: rawSql.length - expectedSql.length,
    });
  });

  it("compacts large IN lists and reports the omitted item count", () => {
    const result = compactSqlForLog(
      "SELECT * FROM users WHERE id IN (1,2,3,4,5,6,7,8)",
    );

    expect(result.sql).toBe(
      "SELECT * FROM users WHERE id IN (1, 2, 3, 4, 5, ... /* +3 more */)",
    );
    expect(result.inListsCompacted).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("truncates long string literals without stopping at escaped single quotes", () => {
    const literalBody = `it''s ${"x".repeat(80)}`;
    const prefix = literalBody.slice(0, 20);
    const omitted = literalBody.length - prefix.length;

    const result = compactSqlForLog(
      `SELECT * FROM logs WHERE message = '${literalBody}'`,
      { maxStringLiteralChars: 20 },
    );

    expect(result.sql).toBe(
      `SELECT * FROM logs WHERE message = '${prefix}...[+${omitted}chars]'`,
    );
    expect(result.literalsTruncated).toBe(1);
  });

  it("caps output at maxOutputChars with a truncation suffix", () => {
    const rawSql = `SELECT ${"x".repeat(100)}`;

    const result = compactSqlForLog(rawSql, { maxOutputChars: 40 });

    expect(result.sql).toBe(`SELECT ${"x".repeat(19)}...[truncated]`);
    expect(result.sql).toHaveLength(40);
    expect(result.truncated).toBe(true);
    expect(result.charsSaved).toBe(rawSql.length - 40);
  });

  it("hard slices output when maxOutputChars is too small for the suffix", () => {
    const result = compactSqlForLog("SELECT 123456789", { maxOutputChars: 10 });

    expect(result.sql).toBe("SELECT 123");
    expect(result.sql).toHaveLength(10);
    expect(result.truncated).toBe(true);
  });

  it("matches lowercase in clauses and emits the canonical compacted form", () => {
    const result = compactSqlForLog(
      "select * from users where id in (1, 2, 3, 4)",
      { maxInListItems: 2 },
    );

    expect(result.sql).toBe(
      "select * from users where id IN (1, 2, ... /* +2 more */)",
    );
    expect(result.inListsCompacted).toBe(1);
  });

  it("sanitizes negative and non-finite maxInListItems values to the default", () => {
    const rawSql = "SELECT * FROM users WHERE id IN (1,2,3,4,5,6)";
    const defaultResult = compactSqlForLog(rawSql);

    for (const maxInListItems of INVALID_LIMIT_VALUES) {
      expect(compactSqlForLog(rawSql, { maxInListItems })).toEqual(defaultResult);
    }
  });

  it("sanitizes negative and non-finite maxStringLiteralChars values to the default", () => {
    const rawSql = `SELECT * FROM logs WHERE message = '${"x".repeat(100)}'`;
    const defaultResult = compactSqlForLog(rawSql);

    for (const maxStringLiteralChars of INVALID_LIMIT_VALUES) {
      expect(compactSqlForLog(rawSql, { maxStringLiteralChars })).toEqual(defaultResult);
    }
  });

  it("sanitizes negative and non-finite maxOutputChars values to the default", () => {
    const rawSql = `SELECT ${"x".repeat(1100)}`;
    const defaultResult = compactSqlForLog(rawSql);

    for (const maxOutputChars of INVALID_LIMIT_VALUES) {
      expect(compactSqlForLog(rawSql, { maxOutputChars })).toEqual(defaultResult);
    }
  });
});
