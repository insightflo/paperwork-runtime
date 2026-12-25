// server/src/__tests__/helpers/test-home-per-file-setup.ts
//
// [S1-45] Per-test-file home folder below the run-scoped temporary root.
//
// [purpose] Registered as a setupFile in server/vitest.config.ts, this runs
// in every test worker before any test file is imported. With no home set by
// the caller it points PAPERCLIP_HOME at a folder that belongs to the
// current test file only, so suites that seed companies and run heartbeats
// write instance state into the run's temporary root instead of the user's
// real ~/.paperwork or ~/.paperclip, and never read what earlier runs left
// behind. The run root itself comes from test-home-root-global-setup.ts.
//
// [caller contract] A home the caller set explicitly (PAPERWORK_HOME or
// PAPERCLIP_HOME, from CI or a developer shell) is kept unchanged: neither
// variable is written. The decision uses the exact precedence and whitespace
// rule of product code (resolvePaperworkEnvKey: PAPERWORK_HOME first, blank
// values count as unset) and the caller state is captured once at module
// scope, so even a non-isolated worker can never mistake a previous test
// file's leftover value for a caller value. Tests that set or delete these
// variables themselves keep working exactly as before: this module runs
// before them and never restores anything afterwards.
//
// [isolation details] Only PAPERCLIP_HOME is set — 26 existing test files
// restore or delete PAPERCLIP_HOME themselves, and PAPERWORK_HOME must not
// win over it (home-paths.ts checks PAPERWORK_HOME first). In this branch
// PAPERWORK_HOME is unset-or-blank by construction (a non-blank value would
// have taken the caller branch), so it cannot win; a blank leftover is
// dropped defensively so no later raw reader can misread it as set.
//
// [fail-closed] A missing, blank, relative, temporary-directory-equal, or
// outside-temp PAPERWORK_TEST_HOME_ROOT throws before any test runs instead
// of silently homing tests into an unknown or too-broad location.
//
// [per-file mechanics] expect.getState().testPath resolves to the worker's
// current test file path (Vitest sets workerState.filepath before running
// setupFiles). The folder name is the file path relative to the working
// directory plus a hash of the absolute path, so two files never share a
// folder even when their sanitized names collide. With the server config's
// isolate:true + forks pool every test file is a fresh process, so the
// module-level setup below runs once per file; in a hypothetical
// non-isolated worker the cached module simply keeps the first file's home
// for that worker, which still never reaches the real user home.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { resolvePaperworkEnvKey } from "@paperwork/shared/env-compat";

import { TEST_HOME_ROOT_ENV_KEY } from "./test-home-root-global-setup.js";

export { TEST_HOME_ROOT_ENV_KEY };

/** Longest folder-name segment; keeps names well under filesystem limits. */
const MAX_FOLDER_NAME_LENGTH = 160;
/** Hash suffix length that makes sanitized-name collisions irrelevant. */
const HASH_LENGTH = 16;

export type TestHomeSetupDecision =
  | { kind: "preserve"; callerHome: string }
  | { kind: "isolate"; root: string; testPath: string; home: string };

export type TestHomeSetupState =
  | {
      kind: "preserve";
      callerHome: string;
      callerPaperworkHome: string | undefined;
      callerPaperclipHome: string | undefined;
    }
  | { kind: "isolate"; root: string; testPath: string; home: string };

/**
 * Caller-explicit home using the product precedence and whitespace rule:
 * PAPERWORK_HOME first, PAPERCLIP_HOME fallback, blank counts as unset.
 */
export function resolveCallerExplicitHome(env: NodeJS.ProcessEnv): string | undefined {
  return resolvePaperworkEnvKey("PAPERWORK_HOME", undefined, env).value;
}

/**
 * Run root, fail-closed: must be an absolute path strictly inside
 * os.tmpdir(). Never the temporary directory itself (removing it would be
 * catastrophic) and never a path from outside it.
 */
export function resolveTestHomeRoot(env: NodeJS.ProcessEnv): string {
  const raw = env[TEST_HOME_ROOT_ENV_KEY];
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      `${TEST_HOME_ROOT_ENV_KEY} is missing or blank; test-home-root-global-setup.ts must run before any test file.`,
    );
  }
  if (!path.isAbsolute(raw)) {
    throw new Error(`${TEST_HOME_ROOT_ENV_KEY} '${raw}' must be an absolute path.`);
  }
  const root = path.resolve(raw);
  const tmpRoot = path.resolve(os.tmpdir());
  const relative = path.relative(tmpRoot, root);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(
      `${TEST_HOME_ROOT_ENV_KEY} '${raw}' must be a directory inside the temporary directory.`,
    );
  }
  return root;
}

/** Single stable, filesystem-safe folder-name segment for one test file path. */
export function testHomeFolderName(testPath: string): string {
  const absolute = path.resolve(testPath);
  const cwdRelative = path.relative(process.cwd(), absolute);
  const display =
    cwdRelative && !cwdRelative.startsWith("..") && !path.isAbsolute(cwdRelative)
      ? cwdRelative
      : absolute;
  const sanitized = display.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const trimmed =
    sanitized.length > MAX_FOLDER_NAME_LENGTH ? sanitized.slice(-MAX_FOLDER_NAME_LENGTH) : sanitized;
  const digest = createHash("sha256").update(absolute).digest("hex").slice(0, HASH_LENGTH);
  return `${trimmed}-${digest}`;
}

/** Home folder for one test file path below a (validated-by-caller) root. Pure. */
export function resolveTestHomeDir(root: string, testPath: string): string {
  return path.join(path.resolve(root), testHomeFolderName(testPath));
}

/** Pure decision: preserve a caller home, or isolate below the run root. */
export function resolveTestHomeDecision(env: NodeJS.ProcessEnv, testPath: string): TestHomeSetupDecision {
  const callerHome = resolveCallerExplicitHome(env);
  if (callerHome) return { kind: "preserve", callerHome };
  const root = resolveTestHomeRoot(env);
  return { kind: "isolate", root, testPath, home: resolveTestHomeDir(root, testPath) };
}

function runTestHomeSetup(): TestHomeSetupState {
  const testPath = expect.getState().testPath;
  if (!testPath) {
    throw new Error("test-home-per-file-setup: no test file path is known; cannot scope the test home folder.");
  }
  // Capture the caller state first; nothing below may read a mutated env.
  const callerPaperworkHome = process.env.PAPERWORK_HOME;
  const callerPaperclipHome = process.env.PAPERCLIP_HOME;
  const decision = resolveTestHomeDecision(process.env, testPath);
  if (decision.kind === "preserve") {
    return {
      kind: "preserve",
      callerHome: decision.callerHome,
      callerPaperworkHome,
      callerPaperclipHome,
    };
  }
  fs.mkdirSync(decision.home, { recursive: true });
  process.env.PAPERCLIP_HOME = decision.home;
  // PAPERWORK_HOME is unset-or-blank here; a non-blank value would have been
  // preserved above. Drop a blank leftover so nothing can treat it as set.
  if (process.env.PAPERWORK_HOME !== undefined) {
    delete process.env.PAPERWORK_HOME;
  }
  return decision;
}

export const testHomeSetupState: TestHomeSetupState = runTestHomeSetup();
