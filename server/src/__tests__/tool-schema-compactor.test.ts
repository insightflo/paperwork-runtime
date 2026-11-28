import { describe, expect, it } from "vitest";
import { compactToolSchema } from "../services/tool-schema-compactor.js";
import type { ToolSchemaNode } from "../services/tool-schema-compactor.js";

describe("compactToolSchema", () => {
  it("does not mutate the input schema", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      description: "  root\n  description  ",
      properties: {
        name: {
          type: "string",
          title: "Name",
          description: "  nested\n  description  ",
          examples: ["alpha"],
        },
      },
    };
    const original = JSON.parse(JSON.stringify(schema)) as ToolSchemaNode;

    const result = compactToolSchema(schema);

    expect(schema).toEqual(original);
    expect(result.schema).not.toBe(schema);
    expect(result.schema.properties).not.toBe(schema.properties);
  });

  it("strips $comment, examples, example, and titles nested under properties", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      title: "Root tool",
      $comment: "root comment",
      properties: {
        query: {
          type: "string",
          title: "Query",
          $comment: "field comment",
          example: "alpha",
          examples: ["alpha", "beta"],
        },
      },
    };

    const result = compactToolSchema(schema);

    expect(result.schema).toEqual({
      type: "object",
      title: "Root tool",
      properties: {
        query: { type: "string" },
      },
    });
    expect(result.strippedKeys).toBe(5);
  });

  it("keeps examples when stripExamples is false", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      properties: {
        query: {
          type: "string",
          example: "alpha",
          examples: ["alpha"],
        },
      },
    };

    const result = compactToolSchema(schema, { stripExamples: false });

    expect(result.schema).toEqual(schema);
    expect(result.strippedKeys).toBe(0);
  });

  it("keeps default by default and strips it when stripDefault is true", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      properties: {
        limit: { type: "number", default: 10 },
      },
    };

    const kept = compactToolSchema(schema);
    const stripped = compactToolSchema(schema, { stripDefault: true });

    expect(kept.schema).toEqual(schema);
    expect(kept.strippedKeys).toBe(0);
    expect(stripped.schema).toEqual({
      type: "object",
      properties: {
        limit: { type: "number" },
      },
    });
    expect(stripped.strippedKeys).toBe(1);
  });

  it("collapses description whitespace and truncates with a trimmedDescriptions count", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      properties: {
        one: {
          type: "string",
          description: "  alpha   beta\n gamma   delta  ",
        },
        two: {
          type: "string",
          description: "  short   text  ",
        },
      },
    };

    const result = compactToolSchema(schema, { maxDescriptionChars: 10 });

    expect(result.schema).toEqual({
      type: "object",
      properties: {
        one: { type: "string", description: "alpha b..." },
        two: { type: "string", description: "short text" },
      },
    });
    expect(result.trimmedDescriptions).toBe(1);
  });

  it("recurses through nested properties and anyOf arrays", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      properties: {
        choice: {
          $comment: "choice comment",
          anyOf: [
            {
              type: "string",
              description: "  first   option  ",
              example: "alpha",
            },
            {
              type: "number",
              description: "second",
              examples: [1],
              default: 1,
            },
          ],
        },
      },
    };

    const result = compactToolSchema(schema, { stripDefault: true });

    expect(result.schema).toEqual({
      type: "object",
      properties: {
        choice: {
          anyOf: [
            { type: "string", description: "first option" },
            { type: "number", description: "second" },
          ],
        },
      },
    });
    expect(result.strippedKeys).toBe(4);
  });

  it("reports accurate original, compacted, and saved character counts", () => {
    const schema: ToolSchemaNode = {
      type: "object",
      description: "  compact   me  ",
      properties: {
        field: {
          type: "string",
          $comment: "remove me",
          example: "value",
        },
      },
    };

    const result = compactToolSchema(schema);
    const expectedOriginalChars = JSON.stringify(schema).length;
    const expectedCompactedChars = JSON.stringify(result.schema).length;

    expect(result.originalChars).toBe(expectedOriginalChars);
    expect(result.compactedChars).toBe(expectedCompactedChars);
    expect(result.savedChars).toBe(expectedOriginalChars - expectedCompactedChars);
    expect(result.savedChars).toBeGreaterThan(0);
  });

  it("rejects maxDescriptionChars values that are not greater than 3", () => {
    expect(() => compactToolSchema({}, { maxDescriptionChars: 3 })).toThrow(RangeError);
    expect(() => compactToolSchema({}, { maxDescriptionChars: Number.NaN })).toThrow(RangeError);
  });
});
