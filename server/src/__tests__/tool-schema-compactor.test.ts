import { describe, expect, it } from "vitest";
import {
  compactToolSchemas,
  DEFAULT_MAX_DESCRIPTION_CHARS,
  type ToolSchemaDefinition,
} from "../services/tool-schema-compactor.js";

function makeTool(overrides: Partial<ToolSchemaDefinition> & { name: string }): ToolSchemaDefinition {
  return {
    parameters: { type: "object", properties: {} },
    ...overrides,
  };
}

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

describe("compactToolSchemas input preservation", () => {
  it("does not mutate caller input objects and preserves schema fields", () => {
    const parameters = {
      type: "object",
      properties: {
        query: { type: "string" },
      },
    };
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
    const result = compactToolSchemas([
      makeTool({ name: "empty", description: "" }),
      { name: "missing" },
    ]);

    expect(result.tools).toHaveLength(2);
    expect(result.tools[0]?.description).toBe("");
    expect("description" in (result.tools[1] ?? {})).toBe(false);
    expect(result.droppedCount).toBe(0);
    expect(result.savedDescriptionChars).toBe(0);
  });

  it("handles an empty tool list", () => {
    expect(compactToolSchemas([])).toEqual({
      tools: [],
      droppedCount: 0,
      savedDescriptionChars: 0,
    });
  });
});
