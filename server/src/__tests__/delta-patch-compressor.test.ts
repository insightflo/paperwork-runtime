import { describe, expect, it } from "vitest";
import { compressUnifiedPatch } from "../services/delta-patch-compressor.js";

describe("compressUnifiedPatch", () => {
  it("returns an empty patch unchanged", () => {
    expect(compressUnifiedPatch("")).toEqual({
      patch: "",
      originalChars: 0,
      compressedChars: 0,
      savedChars: 0,
      droppedBinarySections: 0,
      truncatedHunks: 0,
    });
  });

  it("drops binary file sections by default and preserves them when disabled", () => {
    const binaryPatch = [
      "diff --git a/image.png b/image.png",
      "index 1111111..2222222 100644",
      "Binary files a/image.png and b/image.png differ",
      "diff --git a/readme.md b/readme.md",
      "index 3333333..4444444 100644",
      "--- a/readme.md",
      "+++ b/readme.md",
      "@@ -1 +1 @@",
      "-old text",
      "+new text",
    ].join("\n");

    const dropped = compressUnifiedPatch(binaryPatch);
    expect(dropped.patch).toBe(
      [
        "diff --git a/readme.md b/readme.md",
        "index 3333333..4444444 100644",
        "--- a/readme.md",
        "+++ b/readme.md",
        "@@ -1 +1 @@",
        "-old text",
        "+new text",
      ].join("\n"),
    );
    expect(dropped.droppedBinarySections).toBe(1);

    const preserved = compressUnifiedPatch(binaryPatch, { dropBinaryFiles: false });
    expect(preserved.patch).toBe(binaryPatch);
    expect(preserved.droppedBinarySections).toBe(0);
  });

  it("collapses long context runs while keeping edge context lines", () => {
    const contextPatch = [
      "diff --git a/example.ts b/example.ts",
      "index 1111111..2222222 100644",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1,9 +1,9 @@",
      " context-1",
      " context-2",
      " context-3",
      " context-4",
      " context-5",
      " context-6",
      "-old",
      "+new",
    ].join("\n");

    const result = compressUnifiedPatch(contextPatch, { maxContextLines: 2 });

    expect(result.patch).toBe(
      [
        "diff --git a/example.ts b/example.ts",
        "index 1111111..2222222 100644",
        "--- a/example.ts",
        "+++ b/example.ts",
        "@@ -1,9 +1,9 @@",
        " context-1",
        " context-2",
        " ...",
        " context-5",
        " context-6",
        "-old",
        "+new",
      ].join("\n"),
    );
  });

  it("truncates oversized hunk bodies and counts each truncated hunk", () => {
    const firstBody = `${"-"}${"a".repeat(30)}\n+b`;
    const secondBody = ` ctx\n${"-"}${"c".repeat(30)}\n+d`;
    const hunkPatch = [
      "@@ -1 +1 @@",
      firstBody,
      "@@ -10 +10 @@",
      secondBody,
    ].join("\n");

    const result = compressUnifiedPatch(hunkPatch, { maxHunkChars: 12 });

    expect(result.patch).toBe(
      `@@ -1 +1 @@\n${firstBody.slice(0, 12)}\n... [hunk truncated]\n` +
        `@@ -10 +10 @@\n${secondBody.slice(0, 12)}\n... [hunk truncated]`,
    );
    expect(result.truncatedHunks).toBe(2);
  });

  it("normalizes CRLF line endings", () => {
    const crlfPatch = [
      "diff --git a/example.ts b/example.ts",
      "index 1111111..2222222 100644",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\r\n");

    const result = compressUnifiedPatch(crlfPatch);

    expect(result.patch).toBe(
      [
        "diff --git a/example.ts b/example.ts",
        "index 1111111..2222222 100644",
        "--- a/example.ts",
        "+++ b/example.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
    expect(result.patch).not.toContain("\r");
    expect(result.originalChars).toBe(crlfPatch.length);
  });

  it("reports accurate character savings for the compressed output", () => {
    const rawPatch = [
      "diff --git a/example.ts b/example.ts",
      "index 1111111..2222222 100644",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1,10 +1,10 @@",
      " context-1",
      " context-2",
      " context-3",
      " context-4",
      " context-5",
      " context-6",
      " context-7",
      "-old",
      "+new",
    ].join("\n");
    const expectedPatch = [
      "diff --git a/example.ts b/example.ts",
      "index 1111111..2222222 100644",
      "--- a/example.ts",
      "+++ b/example.ts",
      "@@ -1,10 +1,10 @@",
      " context-1",
      " ...",
      " context-7",
      "-old",
      "+new",
    ].join("\n");

    const result = compressUnifiedPatch(rawPatch, { maxContextLines: 1 });

    expect(result.patch).toBe(expectedPatch);
    expect(result.originalChars).toBe(rawPatch.length);
    expect(result.compressedChars).toBe(expectedPatch.length);
    expect(result.savedChars).toBe(rawPatch.length - expectedPatch.length);
    expect(result.savedChars).toBeGreaterThan(0);
  });
});
