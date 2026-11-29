import { describe, expect, it } from "vitest";
import {
  filterGeneratedDiffSections,
  isGeneratedOrLockfilePath,
} from "../services/package-lock-diff-filter.js";

describe("isGeneratedOrLockfilePath", () => {
  it("matches default lockfile basenames and generated suffixes case-insensitively", () => {
    expect(isGeneratedOrLockfilePath("packages/app/PNPM-LOCK.YAML")).toBe(true);
    expect(isGeneratedOrLockfilePath("rust/CARGO.LOCK")).toBe(true);
    expect(isGeneratedOrLockfilePath("assets/bundle.MIN.JS")).toBe(true);
    expect(isGeneratedOrLockfilePath("assets/icon.SVG")).toBe(true);
    expect(isGeneratedOrLockfilePath("src/index.ts")).toBe(false);
  });

  it("matches custom basenames and suffixes case-insensitively", () => {
    expect(isGeneratedOrLockfilePath("db/SCHEMA.TS", {
      extraIgnoredBasenames: ["schema.ts"],
    })).toBe(true);
    expect(isGeneratedOrLockfilePath("api/client.PB.TS", {
      extraIgnoredSuffixes: [".pb.ts"],
    })).toBe(true);
    expect(isGeneratedOrLockfilePath("api/client.ts", {
      extraIgnoredBasenames: ["schema.ts"],
      extraIgnoredSuffixes: [".pb.ts"],
    })).toBe(false);
  });
});

describe("filterGeneratedDiffSections", () => {
  it("handles an empty diff", () => {
    expect(filterGeneratedDiffSections("")).toEqual({
      diff: "",
      keptFiles: [],
      omittedFiles: [],
      charsSaved: 0,
    });
  });

  it("keeps TypeScript sections and omits pnpm-lock.yaml and Cargo.lock with line counts", () => {
    const sourceSection = [
      "diff --git a/src/index.ts b/src/index.ts",
      "index 1111111..2222222 100644",
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -1,2 +1,2 @@",
      "-const oldValue = 1;",
      "+const newValue = 2;",
      " export const value = newValue;",
      "",
    ].join("\n");
    const pnpmSection = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "index 3333333..4444444 100644",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -1,3 +1,4 @@",
      "-lockfile-old-one",
      "-lockfile-old-two",
      "+lockfile-new-one",
      "+lockfile-new-two",
      "+lockfile-new-three",
      " lockfile-shared",
      "",
    ].join("\n");
    const cargoSection = [
      "diff --git a/Cargo.lock b/Cargo.lock",
      "index 5555555..6666666 100644",
      "--- a/Cargo.lock",
      "+++ b/Cargo.lock",
      "@@ -1 +1 @@",
      "-cargo-old",
      "+cargo-new",
      "",
    ].join("\n");
    const rawDiff = sourceSection + pnpmSection + cargoSection;

    const result = filterGeneratedDiffSections(rawDiff);

    expect(result.diff).toBe(
      sourceSection +
        "[omitted generated diff: pnpm-lock.yaml (+3/-2 lines)]\n" +
        "[omitted generated diff: Cargo.lock (+1/-1 lines)]\n",
    );
    expect(result.keptFiles).toEqual(["src/index.ts"]);
    expect(result.omittedFiles).toEqual(["pnpm-lock.yaml", "Cargo.lock"]);
    expect(result.charsSaved).toBe(rawDiff.length - result.diff.length);
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("omits minified JavaScript and snapshot sections", () => {
    const minifiedSection = [
      "diff --git a/assets/app.min.js b/assets/app.min.js",
      "--- a/assets/app.min.js",
      "+++ b/assets/app.min.js",
      "@@ -1 +1 @@",
      "-old-minified",
      "+new-minified",
      "",
    ].join("\n");
    const snapshotSection = [
      "diff --git a/src/__snapshots__/component.snap b/src/__snapshots__/component.snap",
      "--- a/src/__snapshots__/component.snap",
      "+++ b/src/__snapshots__/component.snap",
      "@@ -1,2 +1 @@",
      "-old snapshot one",
      "-old snapshot two",
      "+new snapshot",
      "",
    ].join("\n");

    const result = filterGeneratedDiffSections(minifiedSection + snapshotSection);

    expect(result.diff).toBe(
      "[omitted generated diff: assets/app.min.js (+1/-1 lines)]\n" +
        "[omitted generated diff: src/__snapshots__/component.snap (+1/-2 lines)]\n",
    );
    expect(result.keptFiles).toEqual([]);
    expect(result.omittedFiles).toEqual([
      "assets/app.min.js",
      "src/__snapshots__/component.snap",
    ]);
  });

  it("uses custom ignored basenames and suffixes when filtering sections", () => {
    const schemaSection = [
      "diff --git a/db/schema.ts b/db/schema.ts",
      "--- a/db/schema.ts",
      "+++ b/db/schema.ts",
      "@@ -1 +1 @@",
      "-export const oldSchema = true;",
      "+export const newSchema = true;",
      "",
    ].join("\n");
    const generatedClientSection = [
      "diff --git a/api/client.pb.ts b/api/client.pb.ts",
      "--- a/api/client.pb.ts",
      "+++ b/api/client.pb.ts",
      "@@ -0,0 +1 @@",
      "+export const generatedClient = true;",
      "",
    ].join("\n");

    const result = filterGeneratedDiffSections(schemaSection + generatedClientSection, {
      extraIgnoredBasenames: ["schema.ts"],
      extraIgnoredSuffixes: [".pb.ts"],
    });

    expect(result.diff).toBe(
      "[omitted generated diff: db/schema.ts (+1/-1 lines)]\n" +
        "[omitted generated diff: api/client.pb.ts (+1/-0 lines)]\n",
    );
    expect(result.keptFiles).toEqual([]);
    expect(result.omittedFiles).toEqual(["db/schema.ts", "api/client.pb.ts"]);
  });

  it("normalizes CRLF line endings in kept sections", () => {
    const rawDiff = [
      "diff --git a/src/crlf.ts b/src/crlf.ts",
      "--- a/src/crlf.ts",
      "+++ b/src/crlf.ts",
      "@@ -1 +1 @@",
      "-oldCrlf",
      "+newCrlf",
      "",
    ].join("\r\n");

    const result = filterGeneratedDiffSections(rawDiff);

    expect(result.diff).toBe(rawDiff.replace(/\r\n/g, "\n"));
    expect(result.diff).not.toContain("\r");
    expect(result.keptFiles).toEqual(["src/crlf.ts"]);
    expect(result.omittedFiles).toEqual([]);
    expect(result.charsSaved).toBe(6);
  });

  it("reports exact charsSaved for an omitted section", () => {
    const rawDiff = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const replacement = "[omitted generated diff: pnpm-lock.yaml (+1/-1 lines)]";

    const result = filterGeneratedDiffSections(rawDiff);

    expect(result.diff).toBe(replacement);
    expect(result.charsSaved).toBe(54);
  });
});
