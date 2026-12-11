// Portions adapted from get-bb/bb (scripts/check-repo-rules.mjs @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- plain .mjs script without type declarations
import * as rules from "../../../scripts/check-repo-rules.mjs";

type Counts = Record<string, Record<string, number>>;
type Problems = Array<{ kind: string; message: string }>;
type Delta = { bootstrap: boolean; problems: Problems; notice: string | null };
const { RULES, scan, compare, compareAgainstBaseBaseline, runSelfTest, readBaseBaseline } = rules as {
  RULES: Array<{ id: string; scanFile?: (text: string, rel: string) => Array<{ line: number; match: string }> }>;
  scan: (root: string) => { counts: Counts; hits: unknown[] };
  compare: (counts: Counts, baseline: Counts) => Problems;
  compareAgainstBaseBaseline: (h: Counts, b: Counts | null, ref?: string) => Delta;
  runSelfTest: () => { ok: boolean; failures: string[] };
  readBaseBaseline: (root: string, ref: string) => Record<string, unknown> | null;
};

const sandbox = mkdtempSync(join(tmpdir(), "repo-rules-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

function makeRepo(name: string, files: Record<string, string>): string {
  const root = join(sandbox, name);
  mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  return root;
}

// Built from fragments so this test file never matches its own rules.
const MOCK_DB = `vi.${"mock"}("drizzle-orm", () => ({}));`;
const SCOPE = `${"@"}scope (.a) { }`;

describe("check-repo-rules scan", () => {
  it("counts the five Paperwork rules and honours allowlists and test exclusions", () => {
    const root = makeRepo("scan", {
      "ui/src/a.css": `${SCOPE}\n`,
      "ui/src/b.tsx": 'export const x = <p className="text-[11px] text-[12.5px]" />;\n',
      "ui/src/c.tsx": 'import { Dialog } from "@radix-ui/react-dialog";\n',
      "ui/src/components/ui/dialog.tsx": 'import * as D from "@radix-ui/react-dialog";\n',
      "ui/src/d.tsx": "const h = { dangerouslySetInnerHTML: { __html: x } };\n",
      "ui/src/components/MarkdownBody.tsx": "const h = { dangerouslySetInnerHTML: { __html: x } };\n",
      "ui/src/e.test.tsx": 'const t = "text-[9px]";\n',
      "server/src/__tests__/f.test.ts": `${MOCK_DB}\n`,
      "server/src/__tests__/g.test.ts": 'vi.mock("./local", () => ({}));\n',
    });
    const { counts } = scan(root);
    expect(counts["no-css-scope"]).toEqual({ "ui/src/a.css": 1 });
    expect(counts["no-arbitrary-text-size"]).toEqual({ "ui/src/b.tsx": 2 });
    expect(counts["no-direct-radix-dialog"]).toEqual({ "ui/src/c.tsx": 1 });
    expect(counts["no-raw-inner-html-in-ui"]).toEqual({ "ui/src/d.tsx": 1 });
    expect(counts["no-mocked-drizzle-in-integration"]).toEqual({
      "server/src/__tests__/f.test.ts": 1,
    });
    expect(Object.keys(counts).sort()).toEqual(RULES.map((rule) => rule.id).sort());
  });
});

describe("check-repo-rules no-secret-format-in-logs", () => {
  const rule = RULES.find((r) => r.id === "no-secret-format-in-logs");
  const flagged = (rel: string, text: string) => (rule?.scanFile?.(text, rel) ?? []).map((hit) => hit.match);
  const rust = (text: string) => flagged("crates/bot-runtime/src/x.rs", text);
  const ts = (text: string) => flagged("server/src/x.ts", text);

  it("catches secret-shaped values passed to Rust and TypeScript log calls", () => {
    expect(rust('eprintln!("tok={device_token}");')).toEqual(["device_token"]);
    expect(rust('eprintln!("{}", api_key);')).toEqual(["api_key"]);
    expect(rust("tracing::warn!(secret = %pkcs8);")).toEqual(["pkcs8"]);
    expect(ts("logger.info(`auth ${bearerToken}`);")).toEqual(["bearerToken"]);
    expect(ts('console.error("fail", clientSecret);')).toEqual(["clientSecret"]);
  });

  it("allows string-literal prose, null/presence checks and counters", () => {
    expect(ts('logger.warn("missing token");')).toEqual([]);
    expect(rust('eprintln!("missing token {{token}}");')).toEqual([]);
    expect(ts("logger.info(`has=${token != null}`);")).toEqual([]);
    expect(rust('eprintln!("{}", token.is_some());')).toEqual([]);
    expect(ts("console.log(!!secret, Boolean(password), token?.length, input_tokens);")).toEqual([]);
  });

  it("allows allowlisted sanitizers wrapping the secret", () => {
    expect(ts("logger.info(redactSecretText(token));")).toEqual([]);
    expect(rust('eprintln!("{}", redact_sensitive(secret));')).toEqual([]);
    expect(rust('eprintln!("{}", sha256_hex(&token));')).toEqual([]);
    expect(rust('eprintln!("{}", unknown_wrapper(token));')).toEqual(["token"]);
  });

  it("treats describeUnreachableServer as a scrubbing formatter but still flags the raw token", () => {
    expect(ts("console.error(pc.red(describeUnreachableServer(err, url, target.token ? [target.token] : [])));")).toEqual([]);
    expect(ts("console.error(describeUnreachableServer(err, url, [target.token]));")).toEqual([]);
    expect(ts("console.error(target.token);")).toEqual(["target.token"]);
  });

  it("ignores comments and Rust cfg(test) modules but not production code beside them", () => {
    const source = [
      '// eprintln!("{}", token);',
      "#[cfg(test)]",
      'mod tests { fn t() { eprintln!("{}", token); } }',
      'fn prod() { eprintln!("{}", secret); }',
    ].join("\n");
    expect(rust(source)).toEqual(["secret"]);
  });

  it("scopes the rule to non-test source files in the configured trees", () => {
    const root = makeRepo("secret-logs", {
      "crates/a/src/lib.rs": 'fn f() { eprintln!("{}", token); }\n',
      "crates/a/tests/it.rs": 'fn f() { eprintln!("{}", token); }\n',
      "server/src/a.ts": "logger.info(`x ${apiKey}`);\n",
      "server/src/__tests__/a.test.ts": "logger.info(`x ${apiKey}`);\n",
      "ui/src/a.ts": "console.log(token);\n",
    });
    expect(scan(root).counts["no-secret-format-in-logs"]).toEqual({ "crates/a/src/lib.rs": 1, "server/src/a.ts": 1 });
  });
});

describe("check-repo-rules compare (two-way ratchet)", () => {
  const live = { "no-css-scope": { "ui/src/a.css": 2 } };

  it("passes on an exact match", () => {
    expect(compare(live, { "no-css-scope": { "ui/src/a.css": 2 } })).toEqual([]);
  });

  it("fails on a new violation", () => {
    const problems = compare(live, { "no-css-scope": { "ui/src/a.css": 1 } });
    expect(problems.map((problem) => problem.kind)).toEqual(["new"]);
    expect(problems[0]?.message).toContain("new violation");
  });

  it("fails on a violation in a file absent from the baseline", () => {
    expect(compare(live, {}).map((problem) => problem.kind)).toEqual(["new"]);
  });

  it("fails on a stale baseline", () => {
    const problems = compare(live, { "no-css-scope": { "ui/src/a.css": 3 } });
    expect(problems.map((problem) => problem.kind)).toEqual(["stale"]);
    expect(problems[0]?.message).toContain(
      "stale baseline — run node scripts/check-repo-rules.mjs --write to lock in improvement",
    );
  });

  it("fails on a stale baseline entry whose file has no live violations", () => {
    const problems = compare({}, { "no-css-scope": { "ui/src/gone.css": 1 } });
    expect(problems.map((problem) => problem.kind)).toEqual(["stale"]);
  });
});

describe("check-repo-rules compareAgainstBaseBaseline", () => {
  const head = { "no-css-scope": { "ui/src/a.css": 2 } };

  it("enters bootstrap mode when the baseline is absent at the base ref", () => {
    const result = compareAgainstBaseBaseline(head, null, "origin/main");
    expect(result.bootstrap).toBe(true);
    expect(result.problems).toEqual([]);
    expect(result.notice).toBe("bootstrap mode: scripts/repo-rules-baseline.json absent at origin/main");
  });

  it("rejects raising the baseline when the base ref has one", () => {
    const result = compareAgainstBaseBaseline(head, { "no-css-scope": { "ui/src/a.css": 1 } }, "origin/main");
    expect(result.bootstrap).toBe(false);
    expect(result.problems.map((problem) => problem.kind)).toEqual(["raised"]);
  });

  it("rejects a brand-new baseline entry when the base ref has one", () => {
    const result = compareAgainstBaseBaseline(head, { "no-css-scope": {} }, "origin/main");
    expect(result.problems).toHaveLength(1);
  });

  it("allows an unchanged or lowered baseline", () => {
    expect(compareAgainstBaseBaseline(head, head).problems).toEqual([]);
    expect(compareAgainstBaseBaseline({ "no-css-scope": { "ui/src/a.css": 1 } }, head).problems).toEqual([]);
  });
});

describe("check-repo-rules runSelfTest", () => {
  it("passes all built-in ratchet and bootstrap cases", () => {
    const result = runSelfTest();
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

const BASELINE = "scripts/repo-rules-baseline.json";
function commitAll(root: string): void {
  const run = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root });
  run("add", "-A");
  run("commit", "-q", "-m", "c");
}
function runCheck(root: string, ...args: string[]) {
  const script = join(__dirname, "../../../scripts/check-repo-rules.mjs");
  return spawnSync(process.execPath, [script, ...args], { env: { ...process.env, PAPERWORK_REPO_RULES_ROOT: root }, encoding: "utf8" });
}

describe("check-repo-rules fail-closed baseline handling", () => {
  it("returns null only when absent at the base ref; parses valid; rejects a bad ref", () => {
    const absent = makeRepo("base-absent", { "README.md": "x\n" });
    commitAll(absent);
    expect(readBaseBaseline(absent, "HEAD")).toBeNull();
    const valid = makeRepo("base-valid", { [BASELINE]: '{"no-css-scope":{}}\n' });
    commitAll(valid);
    expect(readBaseBaseline(valid, "HEAD")).toEqual({ "no-css-scope": {} });
    expect(() => readBaseBaseline(valid, "no-such-ref")).toThrow(/does not resolve/);
  });

  it("throws on corrupt or non-object JSON at the base ref instead of bootstrapping", () => {
    for (const [name, text] of [["corrupt", "{not json"], ["array", "[]"], ["empty", ""]] as const) {
      const root = makeRepo(`base-${name}`, { [BASELINE]: text });
      commitAll(root);
      expect(() => readBaseBaseline(root, "HEAD")).toThrow(/missing or corrupt/);
    }
  });

  it("fails loudly in check mode when the local baseline is missing, even at zero live violations", () => {
    const result = runCheck(makeRepo("local-missing", { "README.md": "x\n" }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing or corrupt scripts/repo-rules-baseline.json");
  });

  it("fails in check mode on a corrupt local baseline; --write still bootstraps", () => {
    const root = makeRepo("local-corrupt", { [BASELINE]: "{oops" });
    expect([runCheck(root).status, runCheck(root, "--write").status, runCheck(root).status]).toEqual([1, 0, 0]);
  });
});
