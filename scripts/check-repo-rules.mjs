#!/usr/bin/env node
// Portions adapted from get-bb/bb (scripts/check-repo-rules.mjs @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
//
// Two-way ratchet for repo rules: live violation counts must equal the committed
// baseline (new violation => fail, stale baseline => fail), and with --base <ref>
// the committed baseline may never be raised relative to <ref>.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SOURCE_EXCLUDE =
  /(^|\/)(node_modules|dist|build|generated|bundled-types|__fixtures__|__snapshots__)\//u;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|test|tests)\//u;
const BASELINE_REL = "scripts/repo-rules-baseline.json";
const STALE_HINT =
  "stale baseline — run node scripts/check-repo-rules.mjs --write to lock in improvement";

const inUi = (rel) => rel.startsWith("ui/src/");
const inUiSource = (rel) => inUi(rel) && /\.(ts|tsx)$/u.test(rel) && !TEST_FILE.test(rel);

export const RULES = [
  {
    id: "no-css-scope",
    files: (rel) =>
      (inUi(rel) || rel.startsWith("packages/plugins/sdk/src/")) &&
      /\.(css|ts|tsx)$/u.test(rel) &&
      !TEST_FILE.test(rel),
    pattern: /@scope\b/gu,
    message:
      "CSS @scope causes severe WebKit style-recalculation costs. Confine styles with zero-specificity :where(<roots>) selector arms instead.",
  },
  {
    id: "no-arbitrary-text-size",
    files: inUiSource,
    pattern: /\btext-\[\d+(?:\.\d+)?px\]/gu,
    message:
      "Arbitrary pixel text size. Use a typography token (text-xs, text-sm, text-base, ...) so scales stay consistent.",
  },
  {
    id: "no-direct-radix-dialog",
    files: (rel) => inUiSource(rel) && rel !== "ui/src/components/ui/dialog.tsx",
    pattern: /from\s+["']@radix-ui\/react-dialog["']/gu,
    message:
      "Import dialogs from ui/src/components/ui/dialog.tsx instead of @radix-ui/react-dialog directly.",
  },
  {
    id: "no-raw-inner-html-in-ui",
    files: (rel) => inUiSource(rel) && !/(^|\/)MarkdownBody\.tsx$/u.test(rel),
    pattern: /dangerouslySetInnerHTML/gu,
    message:
      "dangerouslySetInnerHTML is only allowed in allowlisted sanitized renderers (MarkdownBody.tsx).",
  },
  {
    id: "no-mocked-drizzle-in-integration",
    files: (rel) =>
      rel.startsWith("server/src/__tests__/") && /\.test\.[cm]?[jt]sx?$/u.test(rel),
    pattern: /vi\.mock\(\s*["'](?:drizzle-orm|@paperwork\/db)["']/gu,
    message:
      "Do not mock the database layer in server tests. Use the embedded PostgreSQL test helpers with real migrations.",
  },
];

export function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((rel) => rel !== "" && !SOURCE_EXCLUDE.test(rel));
}

export function scan(root, rules = RULES) {
  const files = trackedFiles(root);
  const counts = {};
  const hits = [];
  for (const rule of rules) {
    counts[rule.id] = {};
    for (const rel of files) {
      if (!rule.files(rel)) continue;
      let text;
      try {
        text = readFileSync(join(root, rel), "utf8");
      } catch {
        continue;
      }
      let count = 0;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        for (const match of lines[i].matchAll(rule.pattern)) {
          count++;
          hits.push({ rule: rule.id, rel, line: i + 1, match: match[0] });
        }
      }
      if (count > 0) counts[rule.id][rel] = count;
    }
  }
  return { counts, hits };
}

/** Local two-way ratchet: live counts must exactly equal the committed baseline. */
export function compare(counts, baseline, rules = RULES) {
  const problems = [];
  for (const rule of rules) {
    const live = counts[rule.id] ?? {};
    const allowed = baseline[rule.id] ?? {};
    for (const [rel, n] of Object.entries(live)) {
      const max = allowed[rel] ?? 0;
      if (n > max) {
        problems.push({
          kind: "new",
          rule: rule.id,
          rel,
          message: `${rel}: ${n - max} new violation(s) of ${rule.id}. ${rule.message}`,
        });
      }
    }
    for (const [rel, max] of Object.entries(allowed)) {
      const n = live[rel] ?? 0;
      if (n < max) {
        problems.push({
          kind: "stale",
          rule: rule.id,
          rel,
          message: `${rel}: ${rule.id} baseline is ${max}, live ${n} — ${STALE_HINT}`,
        });
      }
    }
  }
  return problems;
}

/**
 * Compare the committed (HEAD) baseline against the baseline at the base ref.
 * `baseBaseline === null` means the file is absent at the ref (bootstrap PR): the
 * increase delta check is skipped, the local live === baseline check still applies.
 */
export function compareAgainstBaseBaseline(headBaseline, baseBaseline, baseRef = "<base>") {
  if (baseBaseline === null || baseBaseline === undefined) {
    return {
      bootstrap: true,
      problems: [],
      notice: `bootstrap mode: ${BASELINE_REL} absent at ${baseRef}`,
    };
  }
  const problems = [];
  const ruleIds = new Set([...Object.keys(headBaseline), ...Object.keys(baseBaseline)]);
  for (const ruleId of ruleIds) {
    const head = headBaseline[ruleId] ?? {};
    const base = baseBaseline[ruleId] ?? {};
    for (const [rel, n] of Object.entries(head)) {
      const max = base[rel] ?? 0;
      if (n > max) {
        problems.push({
          kind: "raised",
          rule: ruleId,
          rel,
          message: `${rel}: ${ruleId} baseline raised from ${max} to ${n} vs ${baseRef} (baseline may only go down)`,
        });
      }
    }
  }
  return { bootstrap: false, problems, notice: null };
}

export function baselineFrom(counts) {
  return Object.fromEntries(
    Object.entries(counts).map(([rule, files]) => [
      rule,
      Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    ]),
  );
}

export function runSelfTest() {
  const rules = [{ id: "r" }];
  const mk = (n) => ({ r: n === 0 ? {} : { "a.ts": n } });
  const stale = compare(mk(1), mk(2), rules);
  const raised = compareAgainstBaseBaseline(mk(3), mk(2), "origin/main");
  const boot = compareAgainstBaseBaseline(mk(2), null, "origin/main");
  const cases = [
    ["clean match passes", compare(mk(2), mk(2), rules).length === 0],
    ["live > baseline fails as new", compare(mk(3), mk(2), rules).some((p) => p.kind === "new")],
    ["live < baseline fails as stale", stale.length === 1 && stale[0].message.includes("stale baseline")],
    ["missing base + live === baseline passes (bootstrap)", boot.bootstrap && boot.problems.length === 0 && compare(mk(2), mk(2), rules).length === 0],
    ["missing base + live > baseline still fails", boot.bootstrap && compare(mk(3), mk(2), rules).length > 0],
    ["existing base: raised baseline fails", !raised.bootstrap && raised.problems.some((p) => p.kind === "raised")],
    ["existing base: ratchet down/equal pass", compareAgainstBaseBaseline(mk(1), mk(2)).problems.length === 0 && compareAgainstBaseBaseline(mk(2), mk(2)).problems.length === 0],
  ];
  const failures = cases.filter(([, ok]) => ok !== true).map(([name]) => name);
  return { ok: failures.length === 0, total: cases.length, failures };
}

function parseBaseline(read, label) {
  let parsed = null;
  try {
    parsed = JSON.parse(read());
  } catch {}
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`missing or corrupt ${BASELINE_REL} (${label}): absent or not a JSON object`);
  }
  return parsed;
}

/** null ONLY when the file is genuinely absent at <baseRef> (bootstrap); corrupt/unreadable throws. */
export function readBaseBaseline(root, baseRef) {
  const git = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const exists = (spec) => {
    try {
      git(["cat-file", "-e", spec]);
      return true;
    } catch {
      return false;
    }
  };
  if (!exists(`${baseRef}^{commit}`)) throw new Error(`--base ref ${baseRef} does not resolve to a commit`);
  const spec = `${baseRef}:${BASELINE_REL}`;
  return exists(spec) ? parseBaseline(() => git(["show", spec]), baseRef) : null;
}

/** Check mode: an absent or corrupt local baseline is a hard failure, never `{}`. */
export const readLocalBaseline = (path) =>
  parseBaseline(() => readFileSync(path, "utf8"), "working tree");

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) {
    const result = runSelfTest();
    for (const name of result.failures) console.error(`self-test FAIL: ${name}`);
    console.log(
      result.ok
        ? `Repo rules self-test: OK (${result.total} cases)`
        : `Repo rules self-test: ${result.failures.length}/${result.total} FAILED`,
    );
    return result.ok ? 0 : 1;
  }
  const root = process.env.PAPERWORK_REPO_RULES_ROOT ?? fileURLToPath(new URL("..", import.meta.url));
  const baselinePath = join(root, BASELINE_REL);
  const baseIndex = argv.indexOf("--base");
  const baseRef = baseIndex >= 0 ? argv[baseIndex + 1] : null;
  if (baseIndex >= 0 && !baseRef) return console.error("--base requires a ref argument"), 1;
  const { counts, hits } = scan(root);

  if (argv.includes("--list")) {
    for (const hit of hits) console.log(`${hit.rule}  ${hit.rel}:${hit.line}  ${hit.match}`);
    return 0;
  }

  if (argv.includes("--write")) {
    let committed = {};
    try {
      committed = readLocalBaseline(baselinePath);
    } catch {}
    const increases = compare(counts, committed).filter((problem) => problem.kind === "new");
    if (increases.length > 0 && !argv.includes("--allow-increase")) {
      for (const problem of increases) console.error(problem.message);
      console.error("\nRefusing to raise the baseline. Fix the violations above instead.");
      return 1;
    }
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(baselineFrom(counts), null, 2)}\n`);
    console.log(`Wrote ${baselinePath}`);
    return 0;
  }

  const problems = [];
  try {
    const committed = readLocalBaseline(baselinePath);
    problems.push(...compare(counts, committed));
    if (baseRef) {
      const delta = compareAgainstBaseBaseline(committed, readBaseBaseline(root, baseRef), baseRef);
      if (delta.notice) console.log(delta.notice);
      problems.push(...delta.problems);
    }
  } catch (error) {
    return console.error(error.message), 1;
  }
  if (problems.length === 0) {
    console.log("Repo rules: OK");
    return 0;
  }
  for (const message of new Set(problems.map((problem) => problem.message))) console.error(message);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
