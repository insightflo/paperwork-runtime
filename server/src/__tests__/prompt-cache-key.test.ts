import { describe, expect, it } from "vitest";

import {
  buildStablePromptCacheKey,
  normalizeVolatilePromptPrefix,
  type PromptCacheKeyInput,
} from "../services/prompt-cache-key.js";

function baseInput(overrides: Partial<PromptCacheKeyInput> = {}): PromptCacheKeyInput {
  return {
    adapterType: "anthropic",
    model: "claude-sonnet-4-5",
    systemPrompt: "You are a precise operations agent.",
    toolSchemaHash: "tool-schema-v1",
    companyId: "company-1",
    ...overrides,
  };
}

describe("normalizeVolatilePromptPrefix", () => {
  it("replaces ISO-8601 timestamps and hex UUIDs while counting every replacement", () => {
    const input = [
      "run at 2026-11-29T10:20:30Z",
      "retry at 2026-11-29T10:20:30.123+09:00",
      "request 3f8c2e42-9f5d-4d1a-a7cf-15f4f19d62a1",
      "uppercase 3F8C2E42-9F5D-4D1A-A7CF-15F4F19D62A1",
    ].join("\n");

    const result = normalizeVolatilePromptPrefix(input);

    expect(result).toEqual({
      normalized: [
        "run at <ISO_TS>",
        "retry at <ISO_TS>",
        "request <UUID>",
        "uppercase <UUID>",
      ].join("\n"),
      strippedCount: 4,
    });
  });

  it("preserves empty and whitespace-only prompts without stripping tokens", () => {
    expect(normalizeVolatilePromptPrefix("")).toEqual({ normalized: "", strippedCount: 0 });

    const whitespace = " \n\t ";
    expect(normalizeVolatilePromptPrefix(whitespace)).toEqual({ normalized: whitespace, strippedCount: 0 });
  });

  it("leaves malformed timestamps and UUID-like strings unchanged", () => {
    const input = [
      "missing zone 2026-11-29T10:20:30",
      "bad uuid 3f8c2e42-9f5d-4d1a-a7cf-15f4f19d62a",
      "bad uuid 3f8c2e42-9f5d-4d1a-a7cf-15f4f19d62a12",
    ].join("\n");

    expect(normalizeVolatilePromptPrefix(input)).toEqual({ normalized: input, strippedCount: 0 });
  });
});

describe("buildStablePromptCacheKey", () => {
  it("returns identical cache keys across different timestamps and UUIDs", () => {
    const first = buildStablePromptCacheKey(baseInput({
      systemPrompt: "You are a precise operations agent. Time: 2026-11-29T10:20:30Z. Request: 3f8c2e42-9f5d-4d1a-a7cf-15f4f19d62a1",
    }));
    const second = buildStablePromptCacheKey(baseInput({
      systemPrompt: "You are a precise operations agent. Time: 2027-01-01T00:00:00.999Z. Request: d18f63f0-2371-44ef-9c29-6e846a42f9a8",
    }));

    expect(first.cacheKey).toMatch(/^[0-9a-f]{24}$/);
    expect(second.cacheKey).toBe(first.cacheKey);
    expect(second.normalizedPrefixChars).toBe(first.normalizedPrefixChars);
    expect(second.volatileTokensStripped).toBe(2);
  });

  it("returns identical cache keys across different epoch millisecond timestamps", () => {
    const first = buildStablePromptCacheKey(baseInput({
      systemPrompt: "You are a precise operations agent. Epoch: 1764446430123.",
    }));
    const second = buildStablePromptCacheKey(baseInput({
      systemPrompt: "You are a precise operations agent. Epoch: 1793092800999.",
    }));

    expect(second.cacheKey).toBe(first.cacheKey);
    expect(second.normalizedPrefixChars).toBe(first.normalizedPrefixChars);
    expect(second.volatileTokensStripped).toBe(1);
  });

  it("changes the cache key when the model, tool schema hash, or durable content changes", () => {
    const base = buildStablePromptCacheKey(baseInput());
    const modelChanged = buildStablePromptCacheKey(baseInput({ model: "claude-opus-4-1" }));
    const toolSchemaChanged = buildStablePromptCacheKey(baseInput({ toolSchemaHash: "tool-schema-v2" }));
    const contentChanged = buildStablePromptCacheKey(baseInput({
      systemPrompt: "You are a careful operations agent.",
    }));

    expect(modelChanged.cacheKey).not.toBe(base.cacheKey);
    expect(toolSchemaChanged.cacheKey).not.toBe(base.cacheKey);
    expect(contentChanged.cacheKey).not.toBe(base.cacheKey);
  });

  it("reports normalized prefix characters and volatile token count accurately", () => {
    const result = buildStablePromptCacheKey(baseInput({
      systemPrompt: "Stable instructions.\nVolatile: 2026-11-29T10:20:30.123-05:00 and 3f8c2e42-9f5d-4d1a-a7cf-15f4f19d62a1",
    }));

    expect(result.normalizedPrefixChars).toBe("Stable instructions.\nVolatile: <ISO_TS> and <UUID>".length);
    expect(result.volatileTokensStripped).toBe(2);
  });

  it("handles empty and whitespace-only prompts deterministically", () => {
    const empty = buildStablePromptCacheKey(baseInput({ systemPrompt: "" }));
    const emptyRepeat = buildStablePromptCacheKey(baseInput({ systemPrompt: "" }));
    const whitespace = buildStablePromptCacheKey(baseInput({ systemPrompt: " \n\t " }));

    expect(empty.cacheKey).toBe(emptyRepeat.cacheKey);
    expect(empty.normalizedPrefixChars).toBe(0);
    expect(empty.volatileTokensStripped).toBe(0);
    expect(whitespace.cacheKey).toMatch(/^[0-9a-f]{24}$/);
    expect(whitespace.normalizedPrefixChars).toBe(4);
    expect(whitespace.volatileTokensStripped).toBe(0);
  });
});
