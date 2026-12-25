// server/src/__tests__/helpers/test-home-root-global-setup.ts
//
// [S1-45] Run-scoped temporary home root for server tests.
//
// [purpose] Server tests resolve the paperclip/paperwork home directory
// (server/src/home-paths.ts) whenever neither PAPERWORK_HOME nor
// PAPERCLIP_HOME is set, and previously wrote instance state directly into
// the developer's real ~/.paperwork or ~/.paperclip (measured: 460 company
// folders / 14 GB accumulated there by tests since 12-14). This global setup
// creates one throwaway root per Vitest run below os.tmpdir() and publishes
// its path through PAPERWORK_TEST_HOME_ROOT so the per-file setup
// (test-home-per-file-setup.ts) can hand every test file its own home below
// it. No product code reads this variable.
//
// [teardown] The returned teardown removes exactly this one root,
// recursively and forced. Vitest runs global-setup teardowns after the run,
// including runs with failing tests. A synchronous "exit" handler also covers
// Ctrl-C / SIGINT / SIGTERM / process.exit(), where asynchronous teardowns
// never run. It is PREPENDED: Vitest registers its own "exit" handler before
// global setup runs and that handler calls process.exit() from inside the
// 'exit' event, which skips every listener registered after it (verified:
// node nested-exit repro, append mode silent, prepend mode runs). Only the
// mkdtempSync() path kept in this closure is ever removed: no env
// re-reading, no fixed name, no fallback path, and no automatic cleanup of
// older roots (concurrent runs must not delete each other's roots).
//
// [order] Registered before embedded-postgres-global-setup.ts. Vitest tears
// global setups down in reverse order, so the shared embedded Postgres stops
// first and this root is removed last, after every suite's filesystem
// activity is done.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Environment key that carries the run root to every worker process. */
export const TEST_HOME_ROOT_ENV_KEY = "PAPERWORK_TEST_HOME_ROOT";

/** mkdtemp prefix: keeps the origin of these folders obvious in /tmp. */
export const TEST_HOME_ROOT_PREFIX = "paperwork-tests-";

export async function setup(): Promise<() => Promise<void>> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEST_HOME_ROOT_PREFIX));
  process.env[TEST_HOME_ROOT_ENV_KEY] = root;

  const removeRoot = (): void => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // Best effort only: a leftover temp root is acceptable; the teardown
      // must never mask the real run result by throwing.
    }
  };

  // prependListener, not on: must run before Vitest's own "exit" handler
  // (see the teardown note above).
  process.prependListener("exit", removeRoot);

  return async () => {
    process.off("exit", removeRoot);
    removeRoot();
    delete process.env[TEST_HOME_ROOT_ENV_KEY];
  };
}
