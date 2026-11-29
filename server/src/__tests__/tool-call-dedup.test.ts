import { describe, expect, it } from "vitest";
import {
  canonicalToolCallSignature,
  checkDuplicateToolCall,
  type ToolCallHistoryEntry,
} from "../services/tool-call-dedup.js";

describe("canonicalToolCallSignature", () => {
  it("is insensitive to object key order, including nested objects", () => {
    const first = canonicalToolCallSignature("read_file", {
      path: "src/index.ts",
      options: { encoding: "utf8", startLine: 1 },
    });
    const second = canonicalToolCallSignature("read_file", {
      options: { startLine: 1, encoding: "utf8" },
      path: "src/index.ts",
    });

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
  });

  it("trims the tool name before hashing", () => {
    expect(canonicalToolCallSignature(" read_file ", { path: "a.ts" }))
      .toBe(canonicalToolCallSignature("read_file", { path: "a.ts" }));
  });

  it("changes when the tool name or arguments change", () => {
    const signature = canonicalToolCallSignature("read_file", { path: "a.ts" });

    expect(canonicalToolCallSignature("list_files", { path: "a.ts" })).not.toBe(signature);
    expect(canonicalToolCallSignature("read_file", { path: "b.ts" })).not.toBe(signature);
  });
});

describe("checkDuplicateToolCall", () => {
  it("detects a read-only duplicate and returns the latest matching prior call index", () => {
    const args = { path: "a.ts" };
    const signature = canonicalToolCallSignature("read_file", args);
    const history: ToolCallHistoryEntry[] = [
      { signature, callIndex: 2, mutationEpoch: 0 },
      { signature, callIndex: 7, mutationEpoch: 0 },
      { signature: "other-signature", callIndex: 9, mutationEpoch: 0 },
    ];

    expect(checkDuplicateToolCall({
      toolName: "read_file",
      args,
      readOnly: true,
    }, history)).toEqual({
      isDuplicate: true,
      signature,
      priorCallIndex: 7,
      reason: "duplicate_read_only_call",
    });
  });

  it("does not match a prior call from a different mutation epoch", () => {
    const args = { path: "a.ts" };
    const signature = canonicalToolCallSignature("read_file", args);
    const history: ToolCallHistoryEntry[] = [
      { signature, callIndex: 2, mutationEpoch: 0 },
    ];

    expect(checkDuplicateToolCall({
      toolName: "read_file",
      args,
      readOnly: true,
      mutationEpoch: 1,
    }, history)).toEqual({
      isDuplicate: false,
      signature,
      priorCallIndex: null,
      reason: "no_matching_prior_call",
    });

    expect(checkDuplicateToolCall({
      toolName: "read_file",
      args,
      readOnly: true,
      mutationEpoch: 0,
    }, history)).toMatchObject({
      isDuplicate: true,
      priorCallIndex: 2,
    });
  });

  it("never flags mutating tools as duplicates", () => {
    const args = { path: "a.ts", contents: "export {};\n" };
    const signature = canonicalToolCallSignature("write_file", args);
    const history: ToolCallHistoryEntry[] = [
      { signature, callIndex: 3, mutationEpoch: 0 },
    ];

    expect(checkDuplicateToolCall({
      toolName: "write_file",
      args,
      readOnly: false,
    }, history)).toEqual({
      isDuplicate: false,
      signature,
      priorCallIndex: null,
      reason: "mutating_tool",
    });
  });

  it("returns no duplicate for empty history", () => {
    const args = { path: "a.ts" };
    const signature = canonicalToolCallSignature("read_file", args);

    expect(checkDuplicateToolCall({
      toolName: "read_file",
      args,
      readOnly: true,
    }, [])).toEqual({
      isDuplicate: false,
      signature,
      priorCallIndex: null,
      reason: "no_matching_prior_call",
    });
  });
});
