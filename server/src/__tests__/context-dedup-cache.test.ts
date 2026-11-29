import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deduplicateContextBlocks } from "../services/context-dedup-cache.js";

function expectedSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function expectedReplacement(key: string, content: string): string {
  return `[unchanged: ${key} sha256=${expectedSha256(content)} (${content.length} chars)]`;
}

const longContent = "Reusable instructions and project context. ".repeat(4);

describe("deduplicateContextBlocks", () => {
  it("keeps full content and records hashes on the first turn", () => {
    const result = deduplicateContextBlocks([
      { key: "instructions", content: longContent },
      { key: "task", content: "short task" },
    ], {});

    expect(result.blocks).toEqual([
      {
        key: "instructions",
        content: longContent,
        sha256: expectedSha256(longContent),
        deduplicated: false,
        savedChars: 0,
      },
      {
        key: "task",
        content: "short task",
        sha256: expectedSha256("short task"),
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.nextSeenHashes).toEqual({
      instructions: expectedSha256(longContent),
      task: expectedSha256("short task"),
    });
    expect(result.totalSavedChars).toBe(0);
  });

  it("replaces an unchanged repeated long block and reports saved characters", () => {
    const result = deduplicateContextBlocks([
      { key: "instructions", content: longContent },
    ], {
      instructions: expectedSha256(longContent),
    });

    const replacement = expectedReplacement("instructions", longContent);
    expect(result.blocks).toEqual([
      {
        key: "instructions",
        content: replacement,
        sha256: expectedSha256(longContent),
        deduplicated: true,
        savedChars: longContent.length - replacement.length,
      },
    ]);
    expect(result.blocks[0]?.savedChars).toBeGreaterThan(0);
    expect(result.totalSavedChars).toBe(longContent.length - replacement.length);
    expect(result.nextSeenHashes).toEqual({
      instructions: expectedSha256(longContent),
    });
  });

  it("keeps full content and updates the hash when a block is modified", () => {
    const modifiedContent = `${longContent}updated`;
    const result = deduplicateContextBlocks([
      { key: "instructions", content: modifiedContent },
    ], {
      instructions: expectedSha256(longContent),
    });

    expect(result.blocks).toEqual([
      {
        key: "instructions",
        content: modifiedContent,
        sha256: expectedSha256(modifiedContent),
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.totalSavedChars).toBe(0);
    expect(result.nextSeenHashes).toEqual({
      instructions: expectedSha256(modifiedContent),
    });
  });

  it("bypasses deduplication for pinned blocks even when unchanged", () => {
    const result = deduplicateContextBlocks([
      { key: "system", content: longContent, pinned: true },
    ], {
      system: expectedSha256(longContent),
    });

    expect(result.blocks).toEqual([
      {
        key: "system",
        content: longContent,
        sha256: expectedSha256(longContent),
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.totalSavedChars).toBe(0);
  });

  it("never deduplicates blocks of at most 80 characters even when unchanged", () => {
    const exactThresholdContent = "x".repeat(80);
    const result = deduplicateContextBlocks([
      { key: "small", content: exactThresholdContent },
    ], {
      small: expectedSha256(exactThresholdContent),
    });

    expect(result.blocks).toEqual([
      {
        key: "small",
        content: exactThresholdContent,
        sha256: expectedSha256(exactThresholdContent),
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.totalSavedChars).toBe(0);
  });

  it("stores full 64-character SHA-256 digests", () => {
    const result = deduplicateContextBlocks([
      { key: "instructions", content: longContent },
    ], {});

    expect(result.blocks[0]?.sha256).toHaveLength(64);
    expect(result.nextSeenHashes.instructions).toHaveLength(64);
  });

  it("does not deduplicate when only a truncated hash prefix matches", () => {
    const fullHash = expectedSha256(longContent);
    const result = deduplicateContextBlocks([
      { key: "instructions", content: longContent },
    ], {
      instructions: fullHash.slice(0, 12),
    });

    expect(result.blocks).toEqual([
      {
        key: "instructions",
        content: longContent,
        sha256: fullHash,
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.totalSavedChars).toBe(0);
  });

  it("keeps full content when the placeholder would not be shorter", () => {
    const longKey = "long-key-".repeat(15);
    const content = "x".repeat(81);
    const result = deduplicateContextBlocks([
      { key: longKey, content },
    ], {
      [longKey]: expectedSha256(content),
    });

    expect(result.blocks).toEqual([
      {
        key: longKey,
        content,
        sha256: expectedSha256(content),
        deduplicated: false,
        savedChars: 0,
      },
    ]);
    expect(result.totalSavedChars).toBe(0);
  });
});
