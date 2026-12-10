import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");
const INSTALL_DOCS = [
  "README.md",
  "README.ko.md",
  "docs/start/quickstart.md",
  "docs/ko/start/quickstart.md",
  "doc/CLI.md",
  "doc/PUBLISHING.md",
];

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

function docsPageExists(page: string): boolean {
  return ["md", "mdx"].some((extension) =>
    fs.existsSync(path.join(REPO_ROOT, "docs", `${page}.${extension}`)),
  );
}

function collectNavPages(value: unknown, pages = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const child of value) collectNavPages(child, pages);
    return pages;
  }
  if (!value || typeof value !== "object") return pages;

  for (const [key, child] of Object.entries(value)) {
    if (key === "pages" && Array.isArray(child)) {
      for (const page of child) {
        if (typeof page === "string") pages.add(page);
      }
    } else {
      collectNavPages(child, pages);
    }
  }
  return pages;
}

function navigationPages(): Set<string> {
  const docsJson = JSON.parse(readRepoFile("docs/docs.json")) as unknown;
  return collectNavPages(docsJson);
}

describe("install documentation parity", () => {
  it("keeps every docs.json navigation page backed by a markdown file", () => {
    const pages = navigationPages();
    expect(pages.size).toBeGreaterThan(0);
    const missing = [...pages].filter((page) => !docsPageExists(page));
    expect(missing).toEqual([]);
  });

  it("keeps canonical install docs on the @paperwork/cli package", () => {
    for (const relativePath of INSTALL_DOCS) {
      expect(readRepoFile(relativePath)).toContain("@paperwork/cli");
    }
  });

  it("keeps legacy npx paperclipai onboarding commands out of canonical install docs", () => {
    const legacyInstall = /npx\s+paperclipai(?:@[A-Za-z0-9._-]+)?\s+onboard\b/;
    for (const relativePath of INSTALL_DOCS) {
      expect(readRepoFile(relativePath)).not.toMatch(legacyInstall);
    }
  });

  it("registers and ships the new troubleshooting and verification-gate pages", () => {
    const pages = navigationPages();
    for (const page of [
      "start/troubleshooting",
      "start/onboarding-verification-gate",
      "ko/start/troubleshooting",
      "ko/start/onboarding-verification-gate",
    ]) {
      expect(docsPageExists(page)).toBe(true);
      expect(pages.has(page)).toBe(true);
    }
  });

  it("registers the technical reference pages that previously were orphaned", () => {
    const pages = navigationPages();
    for (const page of [
      "bot-runtime-security-contract",
      "personal-endpoint-bot",
      "workflow-harness-architecture",
      "companies/companies-spec",
      "ko/companies/companies-spec",
    ]) {
      expect(docsPageExists(page)).toBe(true);
      expect(pages.has(page)).toBe(true);
    }
  });
});
