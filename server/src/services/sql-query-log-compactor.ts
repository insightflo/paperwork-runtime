export type CompactSqlLogOptions = {
  maxInListItems?: number;
  maxStringLiteralChars?: number;
  maxOutputChars?: number;
};

export type CompactSqlLogResult = {
  sql: string;
  inListsCompacted: number;
  literalsTruncated: number;
  truncated: boolean;
  charsSaved: number;
};

const DEFAULT_MAX_IN_LIST_ITEMS = 5;
const DEFAULT_MAX_STRING_LITERAL_CHARS = 64;
const DEFAULT_MAX_OUTPUT_CHARS = 1000;
const TRUNCATED_SUFFIX = "...[truncated]";

function sanitizeLimit(value: number | undefined, defaultValue: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return defaultValue;
  }
  return Math.floor(value);
}

function collapseWhitespace(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function compactStringLiterals(
  sql: string,
  maxStringLiteralChars: number,
): { sql: string; literalsTruncated: number } {
  let output = "";
  let cursor = 0;
  let literalsTruncated = 0;

  while (cursor < sql.length) {
    const literalStart = sql.indexOf("'", cursor);
    if (literalStart === -1) {
      output += sql.slice(cursor);
      break;
    }

    output += sql.slice(cursor, literalStart);

    let literalEnd = -1;
    let scan = literalStart + 1;
    while (scan < sql.length) {
      if (sql[scan] !== "'") {
        scan += 1;
        continue;
      }
      if (sql[scan + 1] === "'") {
        scan += 2;
        continue;
      }
      literalEnd = scan;
      break;
    }

    if (literalEnd === -1) {
      output += sql.slice(literalStart);
      cursor = sql.length;
      break;
    }

    const literalBody = sql.slice(literalStart + 1, literalEnd);
    if (literalBody.length > maxStringLiteralChars) {
      const prefix = literalBody.slice(0, maxStringLiteralChars);
      const omitted = literalBody.length - prefix.length;
      output += `'${prefix}...[+${omitted}chars]'`;
      literalsTruncated += 1;
    } else {
      output += sql.slice(literalStart, literalEnd + 1);
    }

    cursor = literalEnd + 1;
  }

  return { sql: output, literalsTruncated };
}

function compactInLists(
  sql: string,
  maxInListItems: number,
): { sql: string; inListsCompacted: number } {
  let inListsCompacted = 0;
  const compactedSql = sql.replace(/\bIN\s*\(([^()]+)\)/gi, (_match, listBody: string) => {
    const items = listBody.split(",").map((item) => item.trim());
    if (items.length <= maxInListItems) {
      return _match;
    }

    inListsCompacted += 1;
    const keptItems = items.slice(0, maxInListItems);
    const omittedCount = items.length - keptItems.length;
    if (keptItems.length === 0) {
      return `IN (... /* +${omittedCount} more */)`;
    }
    return `IN (${keptItems.join(", ")}, ... /* +${omittedCount} more */)`;
  });

  return { sql: compactedSql, inListsCompacted };
}

function applyOutputCap(sql: string, maxOutputChars: number): { sql: string; truncated: boolean } {
  if (sql.length <= maxOutputChars) {
    return { sql, truncated: false };
  }

  if (maxOutputChars >= TRUNCATED_SUFFIX.length) {
    return {
      sql: `${sql.slice(0, maxOutputChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`,
      truncated: true,
    };
  }

  return {
    sql: sql.slice(0, maxOutputChars),
    truncated: true,
  };
}

export function compactSqlForLog(
  rawSql: string,
  options?: CompactSqlLogOptions,
): CompactSqlLogResult {
  const maxInListItems = sanitizeLimit(options?.maxInListItems, DEFAULT_MAX_IN_LIST_ITEMS);
  const maxStringLiteralChars = sanitizeLimit(
    options?.maxStringLiteralChars,
    DEFAULT_MAX_STRING_LITERAL_CHARS,
  );
  const maxOutputChars = sanitizeLimit(options?.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS);

  const literals = compactStringLiterals(rawSql, maxStringLiteralChars);
  const inLists = compactInLists(literals.sql, maxInListItems);
  const whitespaceCollapsed = collapseWhitespace(inLists.sql);
  const capped = applyOutputCap(whitespaceCollapsed, maxOutputChars);

  return {
    sql: capped.sql,
    inListsCompacted: inLists.inListsCompacted,
    literalsTruncated: literals.literalsTruncated,
    truncated: capped.truncated,
    charsSaved: Math.max(0, rawSql.length - capped.sql.length),
  };
}
