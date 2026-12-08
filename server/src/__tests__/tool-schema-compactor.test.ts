import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  compactToolSchemas,
  computeToolSchemaFingerprint,
  createToolSchemaCompactionCache,
  DEFAULT_MAX_DESCRIPTION_CHARS,
  type ToolSchemaDefinition,
} from "../services/tool-schema-compactor.js";
function makeTool(overrides: Partial<ToolSchemaDefinition> & { name: string }): ToolSchemaDefinition {
  return {
    parameters: { type: "object", properties: {} },
    ...overrides,
  };
}
describe("canonicalJson", () => {
  it("sorts object keys recursively, preserves array order, and omits undefined object properties", () => {
    expect(canonicalJson({ b: 2, a: 1, skip: undefined })).toBe('{"a":1,"b":2}');
    expect(canonicalJson({ outer: { z: [2, 1], a: true } })).toBe('{"outer":{"a":true,"z":[2,1]}}');
  });
  it("fails fast on non-JSON values and circular references", () => {
    expect(() => canonicalJson(new Map([["a", 1]]))).toThrow(TypeError);
    expect(() => canonicalJson(new Set(["a"]))).toThrow(TypeError);
    expect(() => canonicalJson(1n)).toThrow(TypeError);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
  });
});
describe("computeToolSchemaFingerprint", () => {
  it("is invariant to object key insertion order", () => {
    const first = makeTool({
      name: "search",
      parameters: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
    });
    const second = makeTool({
      name: "search",
      parameters: { properties: { b: { type: "number" }, a: { type: "string" } }, type: "object" },
    });
    expect(computeToolSchemaFingerprint([first])).toBe(computeToolSchemaFingerprint([second]));
  });
  it("treats equivalent allowlists in arrays and Sets identically", () => {
    const tools = [makeTool({ name: "alpha" }), makeTool({ name: "beta" })];
    expect(computeToolSchemaFingerprint(tools, { allowedNames: new Set(["b", "a"]) })).toBe(
      computeToolSchemaFingerprint(tools, { allowedNames: ["a", "b"] }),
    );
  });
  it("uses the sha256 fingerprint format", () => {
    expect(computeToolSchemaFingerprint([])).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  it("changes when a description changes", () => {
    const before = [makeTool({ name: "alpha", description: "one" })];
    const after = [makeTool({ name: "alpha", description: "two" })];
    expect(computeToolSchemaFingerprint(before)).not.toBe(computeToolSchemaFingerprint(after));
  });
  it("changes when a parameter schema changes", () => {
    const before = [makeTool({ name: "alpha", parameters: { type: "object" } })];
    const after = [makeTool({ name: "alpha", parameters: { type: "object", additionalProperties: false } })];
    expect(computeToolSchemaFingerprint(before)).not.toBe(computeToolSchemaFingerprint(after));
  });
  it("changes when allowedNames changes", () => {
    const tools = [makeTool({ name: "alpha" }), makeTool({ name: "beta" })];
    expect(computeToolSchemaFingerprint(tools, { allowedNames: ["alpha"] })).not.toBe(
      computeToolSchemaFingerprint(tools, { allowedNames: ["beta"] }),
    );
  });
  it("changes when maxDescriptionChars changes", () => {
    const tools = [makeTool({ name: "alpha", description: "x".repeat(100) })];
    expect(computeToolSchemaFingerprint(tools, { maxDescriptionChars: 40 })).not.toBe(
      computeToolSchemaFingerprint(tools, { maxDescriptionChars: 80 }),
    );
  });
});
describe("compactToolSchemas allowedNames filtering", () => {
  it("filters tools using an allowedNames array and counts dropped tools", () => {
    const result = compactToolSchemas(
      [makeTool({ name: "alpha" }), makeTool({ name: "beta" }), makeTool({ name: "gamma" })],
      { allowedNames: ["alpha", "gamma"] },
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["alpha", "gamma"]);
    expect(result.droppedCount).toBe(1);
  });
  it("filters tools using an allowedNames Set", () => {
    const result = compactToolSchemas(
      [makeTool({ name: "alpha" }), makeTool({ name: "beta" }), makeTool({ name: "gamma" })],
      { allowedNames: new Set(["beta"]) },
    );
    expect(result.tools.map((tool) => tool.name)).toEqual(["beta"]);
    expect(result.droppedCount).toBe(2);
  });
  it("drops every tool when allowedNames is empty", () => {
    const result = compactToolSchemas([makeTool({ name: "alpha" })], { allowedNames: [] });
    expect(result.tools).toEqual([]);
    expect(result.droppedCount).toBe(1);
  });
});
describe("compactToolSchemas description compaction", () => {
  it("collapses consecutive whitespace and counts the saved characters", () => {
    const description = "  Search\n\tissues   across\r\n  projects  ";
    const result = compactToolSchemas([makeTool({ name: "search", description })]);
    const compactedDescription = result.tools[0]?.description;
    expect(compactedDescription).toBe("Search issues across projects");
    expect(result.savedDescriptionChars).toBe(description.length - (compactedDescription?.length ?? 0));
  });
  it("truncates long descriptions with an ellipsis within the requested maximum", () => {
    const description = "abcdefghijklmnopqrstuvwxyz".repeat(3);
    const result = compactToolSchemas([makeTool({ name: "long", description })], {
      maxDescriptionChars: 40,
    });
    const compactedDescription = result.tools[0]?.description;
    expect(compactedDescription).toBe(`${description.slice(0, 37)}...`);
    expect(compactedDescription).toHaveLength(40);
    expect(compactedDescription?.endsWith("...")).toBe(true);
    expect(result.savedDescriptionChars).toBe(description.length - 40);
  });
  it("uses the default maximum description length", () => {
    const description = "x".repeat(DEFAULT_MAX_DESCRIPTION_CHARS + 20);
    const result = compactToolSchemas([makeTool({ name: "long", description })]);
    const compactedDescription = result.tools[0]?.description;
    expect(compactedDescription).toHaveLength(DEFAULT_MAX_DESCRIPTION_CHARS);
    expect(compactedDescription?.endsWith("...")).toBe(true);
    expect(result.savedDescriptionChars).toBe(20);
  });
  it("enforces the minimum maximum description length of 24", () => {
    const description = "x".repeat(80);
    const result = compactToolSchemas([makeTool({ name: "long", description })], {
      maxDescriptionChars: 8,
    });
    const compactedDescription = result.tools[0]?.description;
    expect(compactedDescription).toHaveLength(24);
    expect(compactedDescription?.endsWith("...")).toBe(true);
  });
  it("does not truncate descriptions already within the maximum", () => {
    const description = "short description";
    const result = compactToolSchemas([makeTool({ name: "short", description })], {
      maxDescriptionChars: 40,
    });
    expect(result.tools[0]?.description).toBe(description);
    expect(result.savedDescriptionChars).toBe(0);
  });
});
describe("compactToolSchemas input preservation and fingerprints", () => {
  it("does not mutate caller input objects and preserves schema fields", () => {
    const parameters = { type: "object", properties: { query: { type: "string" } } };
    const required = ["query"];
    const input = makeTool({
      name: "search",
      description: "Find\n\nmatching records",
      parameters,
      required,
    });
    const result = compactToolSchemas([input], { maxDescriptionChars: 80 });
    expect(input.description).toBe("Find\n\nmatching records");
    expect(input.parameters).toEqual(parameters);
    expect(input.required).toEqual(["query"]);
    expect(result.tools[0]).not.toBe(input);
    expect(result.tools[0]).toMatchObject({
      name: "search",
      description: "Find matching records",
      parameters,
      required,
    });
  });
  it("returns empty and no-description tools without inventing descriptions", () => {
    const result = compactToolSchemas([makeTool({ name: "empty", description: "" }), { name: "missing" }]);
    expect(result.tools).toHaveLength(2);
    expect(result.tools[0]?.description).toBe("");
    expect("description" in (result.tools[1] ?? {})).toBe(false);
    expect(result.droppedCount).toBe(0);
    expect(result.savedDescriptionChars).toBe(0);
  });
  it("returns the input fingerprint without requiring a hard-coded hash", () => {
    const tools = [makeTool({ name: "alpha" })];
    expect(compactToolSchemas(tools).schemaFingerprint).toBe(computeToolSchemaFingerprint(tools));
    expect(compactToolSchemas([])).toEqual({
      tools: [],
      droppedCount: 0,
      savedDescriptionChars: 0,
      schemaFingerprint: computeToolSchemaFingerprint([]),
    });
  });
});
describe("createToolSchemaCompactionCache", () => {
  it("returns an equivalent compaction for an unchanged schema", () => {
    const cache = createToolSchemaCompactionCache();
    const tools = [makeTool({ name: "alpha", description: "  one   two  " })];
    const first = cache.getOrCompact(tools);
    const second = cache.getOrCompact(tools);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(cache.size()).toBe(1);
    expect(cache.has(first.schemaFingerprint)).toBe(true);
  });
  it("deep-isolates cached entries from caller mutation", () => {
    const cache = createToolSchemaCompactionCache();
    const tools = [makeTool({ name: "alpha", parameters: { nested: { flag: true } }, required: ["x"] })];
    const first = cache.getOrCompact(tools);
    first.tools[0]!.parameters = { poisoned: true };
    first.tools[0]!.required = ["poisoned"];
    const second = cache.getOrCompact(tools);
    expect(second.tools[0]?.parameters).toEqual({ nested: { flag: true } });
    expect(second.tools[0]?.required).toEqual(["x"]);
    expect(cache.size()).toBe(1);
  });
  it("recomputes and stores a new entry when the schema drifts", () => {
    const cache = createToolSchemaCompactionCache();
    const before = cache.getOrCompact([makeTool({ name: "alpha", description: "one" })]);
    const after = cache.getOrCompact([makeTool({ name: "alpha", description: "two" })]);
    expect(after.schemaFingerprint).not.toBe(before.schemaFingerprint);
    expect(cache.size()).toBe(2);
  });
  it("evicts the oldest entry beyond maxEntries", () => {
    const cache = createToolSchemaCompactionCache(2);
    const one = cache.getOrCompact([makeTool({ name: "one" })]);
    const two = cache.getOrCompact([makeTool({ name: "two" })]);
    const three = cache.getOrCompact([makeTool({ name: "three" })]);
    expect(cache.size()).toBe(2);
    expect(cache.has(one.schemaFingerprint)).toBe(false);
    expect(cache.has(two.schemaFingerprint)).toBe(true);
    expect(cache.has(three.schemaFingerprint)).toBe(true);
  });
  it("falls back to bounded capacity when maxEntries is NaN or non-finite", () => {
    const cache = createToolSchemaCompactionCache(Number.NaN);
    for (let i = 0; i < 70; i += 1) cache.getOrCompact([makeTool({ name: `t-${i}` })]);
    expect(cache.size()).toBe(64);
  });
  it("clears all entries", () => {
    const cache = createToolSchemaCompactionCache();
    const result = cache.getOrCompact([makeTool({ name: "alpha" })]);
    cache.clear();
    expect(cache.size()).toBe(0);
    expect(cache.has(result.schemaFingerprint)).toBe(false);
  });
});
