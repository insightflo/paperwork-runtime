// Portions adapted from get-bb/bb (packages/plugin-build/src/scope-plugin-utilities.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

// Zero-dep plugin CSS scoping: rules are confined to the plugin mount root with a
// zero-specificity `:where(<roots>)` arm. The native scoping at-rule is rejected.

const SCOPING_AT_RULE = `@${"scope"}`;

const NESTED_STYLE_RULE_AT_RULES = new Set(["media", "supports", "container", "layer", "starting-style"]);

interface Statement {
  prelude: string;
  body: string | null;
}

export interface ScopePluginUtilitiesOptions {
  /** Also scope class rules that sit outside `@layer utilities` instead of throwing. */
  scopeTopLevelClassRules?: boolean;
}

function escapeAttributeValue(value: string): string {
  if (/[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Plugin id contains control characters.");
  return value.replace(/[\\"]/g, "\\$&");
}

/** Selector list that identifies a plugin's mount root. */
export function pluginScopeRoots(pluginId: string): string {
  return `[data-paperwork-plugin="${escapeAttributeValue(pluginId)}"]`;
}

export function scopePluginUtilities(
  css: string,
  scopeRoots: string,
  options: ScopePluginUtilitiesOptions = {},
): string {
  assertNoScopingAtRule(css);
  const scope = `:where(${scopeRoots})`;

  return splitStatements(css)
    .map((statement) => {
      if (statement.body === null) return statement.prelude;
      if (isUtilitiesLayer(statement.prelude)) {
        return `${statement.prelude}{${scopeStatements(statement.body, scope)}}`;
      }
      if (options.scopeTopLevelClassRules) {
        return scopeStatements(`${statement.prelude}{${statement.body}}`, scope, true);
      }
      assertNoUnscopedClassRule(statement);
      return `${statement.prelude}{${statement.body}}`;
    })
    .join("");
}

const PLUGIN_ROOT_MARKER = /data-paperwork-plugin-root/g;
const PLUGIN_NAME_MARKER = /data-paperwork-plugin(?![-\w])/g;
const PLUGIN_NAME_SEARCH_RADIUS = 120;

/** Offsets of plugin root markers in a JS bundle that have no nearby explicit plugin id. */
export function findUnnamedPluginRoots(js: string): number[] {
  const names = [...js.matchAll(PLUGIN_NAME_MARKER)].map((match) => match.index);
  const claimed = new Set<number>();
  return [...js.matchAll(PLUGIN_ROOT_MARKER)]
    .map((match) => match.index)
    .filter((root) => {
      const near = names
        .filter((name) => !claimed.has(name) && Math.abs(name - root) <= PLUGIN_NAME_SEARCH_RADIUS)
        .sort((a, b) => Math.abs(a - root) - Math.abs(b - root))[0];
      if (near === undefined) return true;
      claimed.add(near);
      return false;
    });
}

const ANONYMOUS_PLUGIN_ROOT_ARM =
  /,\s*\[data-paperwork-plugin-root\]:not\(\[data-paperwork-plugin\]\)/g;

export function dropAnonymousPluginRootScope(css: string): string {
  return rewriteUtilitiesLayers(css, (body) => body.replace(ANONYMOUS_PLUGIN_ROOT_ARM, ""));
}

/** Rewrites the plugin's `[data-paperwork-plugin="id"]` roots to a bare presence attribute. */
export function keyPluginScopeOnAttribute(css: string, pluginId: string): string {
  const named = pluginScopeRoots(pluginId);
  return rewriteUtilitiesLayers(css, (body) =>
    body
      .replace(ANONYMOUS_PLUGIN_ROOT_ARM, "")
      .split(named)
      .join(`[data-paperwork-plugin-scope-${pluginId}]`),
  );
}

function rewriteUtilitiesLayers(css: string, rewrite: (body: string) => string): string {
  return splitStatements(css)
    .map((statement) => {
      if (statement.body === null) return statement.prelude;
      return `${statement.prelude}{${isUtilitiesLayer(statement.prelude) ? rewrite(statement.body) : statement.body}}`;
    })
    .join("");
}

function atRuleName(prelude: string): string {
  return /^@([\w-]+)/.exec(prelude.trim())?.[1]?.toLowerCase() ?? "";
}

function assertNoScopingAtRule(css: string): void {
  for (const statement of splitStatements(css)) {
    if (statement.body === null) continue;
    if (statement.prelude.trim().toLowerCase().startsWith(SCOPING_AT_RULE)) {
      throw new Error(
        `Plugin CSS uses ${SCOPING_AT_RULE} (WebKit style-recalculation storm); use :where(<roots>) arms.`,
      );
    }
    assertNoScopingAtRule(statement.body);
  }
}

function assertNoUnscopedClassRule(statement: Statement): void {
  if (statement.body === null) return;
  const prelude = statement.prelude.trim();

  if (!prelude.startsWith("@")) {
    if (!prelude.includes(".")) return;
    throw new Error(`Plugin CSS class rule outside the utilities layer would leak: ${prelude.slice(0, 80)}`);
  }

  if (!NESTED_STYLE_RULE_AT_RULES.has(atRuleName(prelude))) return;
  for (const nested of splitStatements(statement.body)) {
    assertNoUnscopedClassRule(nested);
  }
}

function isUtilitiesLayer(prelude: string): boolean {
  return /^@layer\s+utilities$/.test(prelude.trim());
}

function scopeStatements(css: string, scope: string, onlyClassRules = false): string {
  return splitStatements(css)
    .map((statement) => {
      if (statement.body === null) return statement.prelude;

      const prelude = statement.prelude.trim();
      if (prelude.startsWith("@")) {
        const body = NESTED_STYLE_RULE_AT_RULES.has(atRuleName(prelude))
          ? scopeStatements(statement.body, scope, onlyClassRules)
          : statement.body;
        return `${statement.prelude}{${body}}`;
      }
      if (onlyClassRules && !prelude.includes(".")) {
        return `${statement.prelude}{${statement.body}}`;
      }

      const nestedSibling = hasNestedSiblingRule(statement.body);
      const originalSelectors = splitSelectorList(prelude);
      const selectors = originalSelectors.flatMap((selector) =>
        nestedSibling || hasSiblingCombinator(selector)
          ? [`${scope} ${selector}`]
          : [`${scope} ${selector}`, `${scope}${selector}`],
      );
      return (originalSelectors.length === 1 ? selectors : [selectors.join(",")])
        .map((selector) => `${selector}{${statement.body}}`)
        .join("");
    })
    .join("");
}

function splitStatements(css: string): Statement[] {
  const statements: Statement[] = [];
  let preludeStart = 0;
  let parenDepth = 0;

  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    if (char === "/" && css[index + 1] === "*") {
      const end = css.indexOf("*/", index + 2);
      if (end < 0) throw new Error("Unterminated comment in compiled plugin CSS.");
      if (parenDepth === 0 && css.slice(preludeStart, index).trim().length === 0) {
        statements.push({ prelude: css.slice(preludeStart, end + 2), body: null });
        preludeStart = end + 2;
      }
      index = end + 1;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      index = findStringEnd(css, index);
      continue;
    }
    if (char === "(") parenDepth += 1;
    else if (char === ")") parenDepth -= 1;
    else if (parenDepth === 0 && char === ";") {
      statements.push({ prelude: css.slice(preludeStart, index + 1), body: null });
      preludeStart = index + 1;
    } else if (parenDepth === 0 && char === "{") {
      const blockEnd = findBlockEnd(css, index);
      statements.push({
        prelude: css.slice(preludeStart, index),
        body: css.slice(index + 1, blockEnd),
      });
      index = blockEnd;
      preludeStart = index + 1;
    }
  }

  const tail = css.slice(preludeStart);
  if (tail.trim().length > 0) statements.push({ prelude: tail, body: null });
  return statements;
}

function splitSelectorList(selectors: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  scan(selectors, 0, (char, index) => {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(selectors.slice(start, index));
      start = index + 1;
    }
  });
  parts.push(selectors.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

function hasNestedSiblingRule(body: string): boolean {
  return splitStatements(body).some((statement) => {
    if (statement.body === null) return false;
    const prelude = statement.prelude.trim();
    if (prelude.startsWith("@")) {
      return NESTED_STYLE_RULE_AT_RULES.has(atRuleName(prelude)) && hasNestedSiblingRule(statement.body);
    }
    return splitSelectorList(prelude).some(hasSiblingCombinator) || hasNestedSiblingRule(statement.body);
  });
}

function hasSiblingCombinator(selector: string): boolean {
  let depth = 0;
  let found = false;
  scan(selector, 0, (char) => {
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
    else if (depth === 0 && char === "&") found = false;
    else if (depth === 0 && (char === "+" || char === "~")) found = true;
  });
  return found;
}

function findBlockEnd(css: string, openIndex: number): number {
  let depth = 0;
  const end = scan(css, openIndex, (char) => {
    if (char === "{") depth += 1;
    else if (char === "}") return (depth -= 1) === 0;
  });
  if (end < 0) throw new Error("Unbalanced braces in compiled plugin CSS.");
  return end;
}

/** Visits characters outside escapes/strings; returns the index where `visit` returned true, else -1. */
function scan(text: string, from: number, visit: (char: string, index: number) => boolean | void): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === "\\") index += 1;
    else if (char === '"' || char === "'") index = findStringEnd(text, index);
    else if (visit(char, index) === true) return index;
  }
  return -1;
}

function findStringEnd(css: string, openIndex: number): number {
  const quote = css[openIndex];
  for (let index = openIndex + 1; index < css.length; index += 1) {
    if (css[index] === "\\") index += 1;
    else if (css[index] === quote) return index;
  }
  throw new Error("Unterminated string in compiled plugin CSS.");
}
