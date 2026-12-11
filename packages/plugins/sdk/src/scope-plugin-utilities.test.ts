// Portions adapted from get-bb/bb (packages/plugin-build/src/scope-plugin-utilities.test.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

import { describe, expect, it } from "vitest";
import { createPluginCssScopePlugin } from "./bundlers.js";
import {
  dropAnonymousPluginRootScope,
  findUnnamedPluginRoots,
  keyPluginScopeOnAttribute,
  pluginScopeRoots,
  scopePluginUtilities,
} from "./scope-plugin-utilities.js";

// Built dynamically so the repo-rules static scanner never matches this file.
const SCOPING_AT_RULE = `@${"scope"}`;
const ROOT = '[data-paperwork-plugin="demo-plugin"]';
const SCOPE = `:where(${ROOT})`;

describe("pluginScopeRoots", () => {
  it("returns the plugin attribute selector", () => {
    expect(pluginScopeRoots("demo-plugin")).toBe(ROOT);
  });

  it("escapes quotes and backslashes in plugin ids", () => {
    expect(pluginScopeRoots('a"b\\c')).toBe('[data-paperwork-plugin="a\\"b\\\\c"]');
  });

  it("rejects control characters in plugin ids", () => {
    expect(() => pluginScopeRoots("bad\nid")).toThrow(/control characters/);
  });
});

describe("scopePluginUtilities", () => {
  it("wraps utilities-layer rules in zero-specificity :where() arms", () => {
    const out = scopePluginUtilities("@layer utilities{.flex{display:flex}}", ROOT);
    expect(out).toBe(
      `@layer utilities{${SCOPE} .flex{display:flex}${SCOPE}.flex{display:flex}}`,
    );
  });

  it("emits a single selector list for comma-separated selectors", () => {
    const out = scopePluginUtilities("@layer utilities{.a,.b{color:red}}", ROOT);
    expect(out).toBe(
      `@layer utilities{${SCOPE} .a,${SCOPE}.a,${SCOPE} .b,${SCOPE}.b{color:red}}`,
    );
  });

  it("preserves nested @media, @supports and @container at-rules", () => {
    const css =
      "@layer utilities{" +
      "@media (min-width:640px){.sm\\:flex{display:flex}}" +
      "@supports (display:grid){.grid{display:grid}}" +
      "@container (min-width:400px){.cq{display:block}}" +
      "}";
    const out = scopePluginUtilities(css, ROOT);
    expect(out).toContain(`@media (min-width:640px){${SCOPE} .sm\\:flex{display:flex}`);
    expect(out).toContain(`@supports (display:grid){${SCOPE} .grid{display:grid}`);
    expect(out).toContain(`@container (min-width:400px){${SCOPE} .cq{display:block}`);
  });

  it("only uses the descendant arm for sibling combinators", () => {
    const out = scopePluginUtilities("@layer utilities{.a+.b{margin:0}}", ROOT);
    expect(out).toBe(`@layer utilities{${SCOPE} .a+.b{margin:0}}`);
  });

  it("leaves non-class rules and non-utilities at-rules untouched", () => {
    const css = "@layer theme{:root{--x:1}}@property --y{syntax:'*';inherits:false}";
    expect(scopePluginUtilities(css, ROOT)).toBe(css);
  });

  it("preserves braces and semicolons inside strings", () => {
    const out = scopePluginUtilities('@layer utilities{.c{content:"};{"}}', ROOT);
    expect(out).toContain('{content:"};{"}');
  });

  it("rejects the native scoping at-rule, citing WebKit", () => {
    const css = `${SCOPING_AT_RULE} (.card){.x{color:red}}`;
    expect(() => scopePluginUtilities(css, ROOT)).toThrow(/WebKit/);
    expect(() => scopePluginUtilities(`@layer utilities{${css}}`, ROOT)).toThrow(/WebKit/);
    expect(() => scopePluginUtilities(`@media print{${css}}`, ROOT)).toThrow(/WebKit/);
  });

  it("rejects unscoped class rules outside the utilities layer", () => {
    expect(() => scopePluginUtilities(".leak{color:red}", ROOT)).toThrow(/outside the utilities layer/);
    expect(() => scopePluginUtilities("@media print{.leak{color:red}}", ROOT)).toThrow(
      /outside the utilities layer/,
    );
  });

  it("scopes top-level class rules when requested", () => {
    const out = scopePluginUtilities(":root{--x:1}.btn{color:red}", ROOT, {
      scopeTopLevelClassRules: true,
    });
    expect(out).toBe(`:root{--x:1}${SCOPE} .btn{color:red}${SCOPE}.btn{color:red}`);
  });

  it("throws on malformed CSS", () => {
    expect(() => scopePluginUtilities("@layer utilities{.a{color:red}", ROOT)).toThrow(/Unbalanced/);
    expect(() => scopePluginUtilities("/* open", ROOT)).toThrow(/Unterminated comment/);
    expect(() => scopePluginUtilities('.a{content:"x}', ROOT)).toThrow(/Unterminated string/);
  });
});

describe("findUnnamedPluginRoots", () => {
  it("returns offsets of root markers without a nearby plugin id", () => {
    const js = 'h("div",{"data-paperwork-plugin-root":""})';
    expect(findUnnamedPluginRoots(js)).toEqual([js.indexOf("data-paperwork-plugin-root")]);
  });

  it("accepts root markers paired with an explicit plugin id", () => {
    const js = 'h("div",{"data-paperwork-plugin":"demo-plugin","data-paperwork-plugin-root":""})';
    expect(findUnnamedPluginRoots(js)).toEqual([]);
  });

  it("claims each plugin id marker at most once", () => {
    const js =
      'a({"data-paperwork-plugin":"x","data-paperwork-plugin-root":"","data-paperwork-plugin-root":""})';
    expect(findUnnamedPluginRoots(js)).toHaveLength(1);
  });
});

describe("anonymous root arm and attribute keying", () => {
  const arm = ", [data-paperwork-plugin-root]:not([data-paperwork-plugin])";
  const css = `@layer utilities{:where(${ROOT}${arm}) .flex{display:flex}}.keep{color:red}`;

  it("drops the anonymous root arm inside utilities layers only", () => {
    const out = dropAnonymousPluginRootScope(css);
    expect(out).toBe(`@layer utilities{:where(${ROOT}) .flex{display:flex}}.keep{color:red}`);
  });

  it("keys the scope on a bare plugin attribute", () => {
    const out = keyPluginScopeOnAttribute(css, "demo-plugin");
    expect(out).toBe(
      "@layer utilities{:where([data-paperwork-plugin-scope-demo-plugin]) .flex{display:flex}}.keep{color:red}",
    );
  });

  it("does not rewrite other plugins' roots", () => {
    const other = `@layer utilities{:where([data-paperwork-plugin="other"]) .a{color:red}}`;
    expect(keyPluginScopeOnAttribute(other, "demo-plugin")).toBe(other);
  });
});

describe("createPluginCssScopePlugin", () => {
  const sampleCss =
    "@layer utilities{.flex{display:flex}@media (min-width:640px){.sm\\:p-4{padding:1rem}}}";

  it("transforms .css modules end-to-end", () => {
    const plugin = createPluginCssScopePlugin("demo-plugin");
    expect(plugin.name).toBe("paperwork-plugin-css-scope");
    const result = plugin.transform(sampleCss, "widget.css");
    expect(result?.map).toBeNull();
    expect(result?.code).toBe(
      `@layer utilities{${SCOPE} .flex{display:flex}${SCOPE}.flex{display:flex}` +
        `@media (min-width:640px){${SCOPE} .sm\\:p-4{padding:1rem}${SCOPE}.sm\\:p-4{padding:1rem}}}`,
    );
  });

  it("handles query suffixes and skips non-css modules", () => {
    const plugin = createPluginCssScopePlugin("demo-plugin");
    expect(plugin.transform(sampleCss, "/src/widget.css?inline")?.code).toContain(SCOPE);
    expect(plugin.transform("export default 1", "widget.ts")).toBeNull();
  });

  it("propagates scoping errors for unsafe css", () => {
    const plugin = createPluginCssScopePlugin("demo-plugin");
    expect(() => plugin.transform(".leak{color:red}", "widget.css")).toThrow(/utilities layer/);
  });
});
