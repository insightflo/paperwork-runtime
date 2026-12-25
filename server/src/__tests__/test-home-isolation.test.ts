// [S1-45 proof test] Server tests must own their home directory.
//
// Before every test file imports, a setupFiles entry
// (src/__tests__/helpers/test-home-per-file-setup.ts) gives this file its own
// home folder below the run-scoped temporary root created by the global setup
// (src/__tests__/helpers/test-home-root-global-setup.ts). This suite proves
// the contract from the plan:
//   1. with no home variable set by the caller, resolvePaperclipHomeDir()
//      resolves below the run root (never the user's real ~/.paperwork or
//      ~/.paperclip),
//   2. two different test files get different folders,
//   3. an explicitly set caller home (PAPERWORK_HOME or PAPERCLIP_HOME) is
//      kept untouched (CI or a developer gets their own value),
//   4. the root is validated fail-closed: missing, blank, relative, the temp
//      dir itself, or a path outside the temp dir must never be used as a
//      home root.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { resolvePaperclipHomeDir } from "../home-paths.js";
import {
  TEST_HOME_ROOT_ENV_KEY,
  resolveCallerExplicitHome,
  resolveTestHomeDecision,
  resolveTestHomeDir,
  resolveTestHomeRoot,
  testHomeFolderName,
  testHomeSetupState,
} from "./helpers/test-home-per-file-setup.js";

function makeSyntheticRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "s145-synthetic-root-"));
}

function cleanupSyntheticRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

const THIS_TEST_FILE = fileURLToPath(import.meta.url);

describe("server test home isolation (S1-45)", () => {
  it("provides a run-scoped temporary root through the environment", () => {
    const root = resolveTestHomeRoot(process.env);
    // The global setup created this directory before any test file ran; the
    // per-file setup may already have created this file's home below it.
    expect(root.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`)).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
  });

  it("isolates this file's home below the run root when the caller set no home", () => {
    if (testHomeSetupState.kind !== "isolate") {
      // This environment (CI or developer shell) set PAPERWORK_HOME or
      // PAPERCLIP_HOME explicitly; the caller-preservation branch is asserted
      // by the next test and the isolation branch by the synthetic tests.
      return;
    }
    const { root, testPath, home } = testHomeSetupState;
    expect(testPath).toBeTruthy();
    expect(path.resolve(testPath)).toBe(path.resolve(THIS_TEST_FILE));
    expect(process.env.PAPERCLIP_HOME).toBe(home);
    // home is exactly one folder segment directly below the run root
    expect(path.dirname(home)).toBe(root);
    // home-paths resolves this very home for the whole test file
    expect(resolvePaperclipHomeDir()).toBe(path.resolve(home));
    // ... and PAPERWORK_HOME never wins over it
    const paperworkHome = process.env.PAPERWORK_HOME;
    expect(paperworkHome === undefined || paperworkHome.trim() === "").toBe(true);
  });

  it("keeps a caller-set home untouched", () => {
    if (testHomeSetupState.kind !== "preserve") {
      // No caller home in this environment; the preservation branches are
      // asserted by the synthetic decision tests below.
      return;
    }
    const { callerHome, callerPaperworkHome, callerPaperclipHome } = testHomeSetupState;
    expect(callerHome).toBeTruthy();
    expect(resolveCallerExplicitHome(process.env)).toBe(callerHome);
    expect(process.env.PAPERWORK_HOME).toBe(callerPaperworkHome);
    expect(process.env.PAPERCLIP_HOME).toBe(callerPaperclipHome);
  });

  it("gives two different test files different home folders", () => {
    const root = makeSyntheticRoot();
    try {
      const alpha = resolveTestHomeDir(root, "/virtual/suites/alpha.test.ts");
      const beta = resolveTestHomeDir(root, "/virtual/suites/beta.test.ts");
      const alphaAgain = resolveTestHomeDir(root, "/virtual/suites/alpha.test.ts");
      expect(alpha).not.toBe(beta);
      expect(alpha).toBe(alphaAgain);
      for (const home of [alpha, beta]) {
        expect(path.dirname(home)).toBe(path.resolve(root));
      }
      // computing a home must not create it; only the live setup does that
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      cleanupSyntheticRoot(root);
    }
  });

  it("uses a single safe folder-name segment per test file path", () => {
    const testPath = "/virtual/suites/with spaces+odd:chars.test.ts";
    const name = testHomeFolderName(testPath);
    expect(name).toBe(testHomeFolderName(testPath));
    expect(name).not.toContain(path.sep);
    expect(name).toMatch(/^[a-zA-Z0-9._-]+$/);
    expect(name.length).toBeLessThan(250);
  });

  it("preserves an explicit caller PAPERCLIP_HOME", () => {
    const decision = resolveTestHomeDecision({ PAPERCLIP_HOME: "/explicit/caller-home" }, "/virtual/t.test.ts");
    expect(decision).toEqual({ kind: "preserve", callerHome: "/explicit/caller-home" });
  });

  it("preserves an explicit caller PAPERWORK_HOME", () => {
    const decision = resolveTestHomeDecision({ PAPERWORK_HOME: "/explicit/work-home" }, "/virtual/t.test.ts");
    expect(decision).toEqual({ kind: "preserve", callerHome: "/explicit/work-home" });
  });

  it("preserves PAPERCLIP_HOME when PAPERWORK_HOME is only whitespace (compat blank rule)", () => {
    const decision = resolveTestHomeDecision(
      { PAPERWORK_HOME: "   ", PAPERCLIP_HOME: "/explicit/legacy-home" },
      "/virtual/t.test.ts",
    );
    expect(decision).toEqual({ kind: "preserve", callerHome: "/explicit/legacy-home" });
  });

  it("treats blank caller homes as unset and isolates below the run root", () => {
    const root = makeSyntheticRoot();
    try {
      const decision = resolveTestHomeDecision(
        { PAPERWORK_HOME: " ", PAPERCLIP_HOME: "  ", [TEST_HOME_ROOT_ENV_KEY]: root },
        "/virtual/t.test.ts",
      );
      expect(decision).toEqual({
        kind: "isolate",
        root: path.resolve(root),
        testPath: "/virtual/t.test.ts",
        home: resolveTestHomeDir(root, "/virtual/t.test.ts"),
      });
    } finally {
      cleanupSyntheticRoot(root);
    }
  });

  it("fails closed when the run root is missing, blank, relative, the temp dir itself, or outside it", () => {
    expect(() => resolveTestHomeRoot({})).toThrow(new RegExp(TEST_HOME_ROOT_ENV_KEY));
    expect(() => resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: "" })).toThrow(new RegExp(TEST_HOME_ROOT_ENV_KEY));
    expect(() => resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: "   " })).toThrow(new RegExp(TEST_HOME_ROOT_ENV_KEY));
    expect(() => resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: "relative/root" })).toThrow(/absolute/);
    expect(() => resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: os.tmpdir() })).toThrow(/temporary/);
    const outsideRoot = path.resolve(os.tmpdir(), "..", "s145-outside-root");
    expect(() => resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: outsideRoot })).toThrow(/temporary/);
  });

  it("accepts the live run root as a valid root", () => {
    const root = makeSyntheticRoot();
    try {
      expect(resolveTestHomeRoot({ [TEST_HOME_ROOT_ENV_KEY]: root })).toBe(path.resolve(root));
    } finally {
      cleanupSyntheticRoot(root);
    }
  });
});
