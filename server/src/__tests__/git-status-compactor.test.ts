import { describe, expect, it } from "vitest";
import { compactGitStatusShort } from "../services/git-status-compactor.js";

describe("compactGitStatusShort", () => {
  it("returns an empty result for empty status output", () => {
    expect(compactGitStatusShort("")).toEqual({
      text: "",
      totalEntries: 0,
      keptEntries: 0,
      omittedEntries: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("leaves a small status output untouched", () => {
    const input = " M server/src/services/a.ts\n?? server/src/services/b.ts";

    expect(compactGitStatusShort(input)).toEqual({
      text: input,
      totalEntries: 2,
      keptEntries: 2,
      omittedEntries: 0,
      truncated: false,
      charsSaved: 0,
    });
  });

  it("preserves a branch header at the top", () => {
    const input = "## main\n M server/src/services/a.ts";

    expect(compactGitStatusShort(input).text).toBe(input);
  });

  it("groups entries by directory and summarizes files over maxFilesPerDir", () => {
    const input = [
      " M server/src/services/a.ts",
      " M server/src/other/z.ts",
      " M server/src/services/b.ts",
      " M server/src/services/c.ts",
      " M server/src/other/y.ts",
      " M server/src/services/d.ts",
    ].join("\n");

    const result = compactGitStatusShort(input, {
      maxFilesPerDir: 2,
      maxTotalLines: 20,
    });

    expect(result.text).toBe([
      " M server/src/services/a.ts",
      " M server/src/services/b.ts",
      "   ... (2 more in server/src/services/)",
      " M server/src/other/z.ts",
      " M server/src/other/y.ts",
    ].join("\n"));
    expect(result.totalEntries).toBe(6);
    expect(result.keptEntries).toBe(4);
    expect(result.omittedEntries).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it("enforces the global maxTotalLines cap with an omitted entries line", () => {
    const input = [
      " M one.ts",
      " M two.ts",
      " M three.ts",
      " M four.ts",
      " M five.ts",
      " M six.ts",
    ].join("\n");

    const result = compactGitStatusShort(input, {
      maxFilesPerDir: 10,
      maxTotalLines: 4,
    });

    expect(result.text).toBe([
      " M one.ts",
      " M two.ts",
      " M three.ts",
      "... (3 more entries omitted)",
    ].join("\n"));
    expect(result.text.split("\n")).toHaveLength(4);
    expect(result.totalEntries).toBe(6);
    expect(result.keptEntries).toBe(3);
    expect(result.omittedEntries).toBe(3);
  });

  it("uses root as the directory label for root-level files", () => {
    const input = " M a.ts\n M b.ts\n M c.ts";

    const result = compactGitStatusShort(input, {
      maxFilesPerDir: 2,
      maxTotalLines: 10,
    });

    expect(result.text).toBe(" M a.ts\n M b.ts\n   ... (1 more in root)");
    expect(result.omittedEntries).toBe(1);
  });

  it("normalizes CRLF line endings and drops empty trailing lines", () => {
    const result = compactGitStatusShort("## main\r\n M a.ts\r\n\r\n");

    expect(result.text).toBe("## main\n M a.ts");
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("sanitizes negative and non-finite maxFilesPerDir values to one", () => {
    const input = " M a.ts\n M b.ts";

    for (const maxFilesPerDir of [-2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = compactGitStatusShort(input, {
        maxFilesPerDir,
        maxTotalLines: 10,
      });

      expect(result.text).toBe(" M a.ts\n   ... (1 more in root)");
      expect(result.keptEntries).toBe(1);
      expect(result.omittedEntries).toBe(1);
    }
  });

  it("sanitizes negative and non-finite maxTotalLines values to one", () => {
    const input = " M a.ts\n M b.ts";

    for (const maxTotalLines of [-2, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = compactGitStatusShort(input, {
        maxFilesPerDir: 5,
        maxTotalLines,
      });

      expect(result.text).toBe("... (2 more entries omitted)");
      expect(result.text.split("\n")).toHaveLength(1);
      expect(result.keptEntries).toBe(0);
      expect(result.omittedEntries).toBe(2);
    }
  });
});
