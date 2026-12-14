#!/usr/bin/env node
// [HARNESS-R2 2026-12-14] deterministic diff snapshots, added-line leak scan, failure signatures.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { git, parseGitStatus, zlist } from "./ci-impact-plan.mjs";

export const DETERMINISTIC_DIFF_FLAGS = [
  "-c", "core.quotepath=off", "diff", "--src-prefix=a/", "--dst-prefix=b/",
  "--diff-algorithm=myers", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
];
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const posix = (rel) => rel.split(path.sep).join("/");

export function isIgnoredVerifyUntracked(rel, extraExcludedRel = null) {
  const file = posix(rel);
  const excluded = extraExcludedRel ? posix(extraExcludedRel) : null;
  return file.startsWith(".herdr/verify/") || (excluded !== null && (
    file === excluded || file === `${excluded}.tmp` || file.startsWith(`${excluded}.tmp.`)
  ));
}

function untrackedFiles(cwd, excludedRel) {
  return zlist(git(cwd, ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard", "-z"]))
    .filter((rel) => !isIgnoredVerifyUntracked(rel, excludedRel)).sort();
}

export function computeDiffSnapshot({ cwd, baseSha, excludedRel = null }) {
  const headSha = git(cwd, ["rev-parse", "HEAD"]).trim();
  const rows = parseGitStatus(git(cwd, ["-c", "core.quotepath=off", "status", "--porcelain", "-z"]));
  const allUntracked = zlist(git(cwd, ["-c", "core.quotepath=off", "ls-files", "--others", "--exclude-standard", "-z"])).sort();
  const relevant = rows.filter((row) => {
    if (row.status !== "??" || isIgnoredVerifyUntracked(row.path, excludedRel)) return row.status !== "??";
    if (!row.path.endsWith("/")) return true;
    return allUntracked.some((file) => file.startsWith(row.path) && !isIgnoredVerifyUntracked(file, excludedRel));
  });
  const dirtyPaths = [...new Set(relevant.map((row) => row.path))].sort();
  const diffCommitted = git(cwd, [...DETERMINISTIC_DIFF_FLAGS, "--binary", "-U3", `${baseSha}...HEAD`]);
  const diffWorktree = git(cwd, [...DETERMINISTIC_DIFF_FLAGS, "--binary", "-U3", "HEAD"]);
  const untracked = allUntracked.filter((rel) => !isIgnoredVerifyUntracked(rel, excludedRel))
    .map((rel) => `${rel}\0${sha256Hex(readFileSync(path.join(cwd, rel)))}`);
  const untrackedDigest = sha256Hex(untracked.join("\0"));
  const diffFingerprint = sha256Hex(`v1\0${baseSha}\0${headSha}\0${diffCommitted}\0WT\0${diffWorktree}\0UT\0${untrackedDigest}`);
  return { headSha, workingTreeClean: dirtyPaths.length === 0, dirtyPaths, diffFingerprint };
}

const rx = (id, ...parts) => ({ id, re: new RegExp(parts.join("")) });
const userAllow = "dev|user|alice|bob|example|your-?user|yourname|username|me|you|operator|app|paperclipuser|dotta|<[^>]+>";
export const LEAK_RULES = [
  rx("private-key-pem", "-----BEGIN (?:[A-Z0-9 ]+ )?", "PRIVATE", " KEY-----"),
  rx("aws-access-key", "\\b", "AK", "IA[0-9A-Z]{16}\\b"),
  rx("github-pat", "\\b(?:gh", "[pousr]_[A-Za-z0-9]{20,}|github", "_pat_[A-Za-z0-9_]{20,})\\b"),
  rx("paperwork-token", "\\b(?:pcp", "_(?:term_|bot_)?[A-Za-z0-9_-]{16,}|pw", "k_[A-Za-z0-9_-]{16,})\\b"),
  rx("openai-style-key", "\\bs", "k-(?:proj-)?[A-Za-z0-9_-]{20,}\\b"),
  rx("npm-auth-token", "_auth", "Token\\s*=\\s*[^\\s$\"'<>]{8,}"),
  rx("local-macos-abs-path", "/Users/(?!(?:", userAllow, ")\\b)[a-zA-Z0-9._-]+/"),
  rx("private-ops-path", "(?:^|[\\s\"'(=/])", "_op", "s/"),
];

export function redactSecretText(text) {
  let out = String(text);
  for (const rule of LEAK_RULES) {
    const source = rule.id === "local-macos-abs-path" ? rule.re.source : rule.re.source.replaceAll("\\b", "");
    out = out.replace(new RegExp(source, "g"), `[REDACTED:${rule.id}]`);
  }
  return out;
}

function scanLine(line, file, lineNo, findings) {
  for (const rule of LEAK_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(line)) findings.push({ file, line: lineNo, ruleId: rule.id });
  }
}

export function scanUnifiedDiffText(text) {
  const findings = [];
  let inHunk = false; let currentFile = null; let lineNo = 0;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      const marker = raw.lastIndexOf(" b/");
      currentFile = marker === -1 ? null : raw.slice(marker + 3);
      continue;
    }
    if (!inHunk && (raw.startsWith("+++ ") || raw.startsWith("--- "))) {
      if (raw.startsWith("+++ b/")) currentFile = raw.slice(6);
      if (raw.startsWith("+++ /dev/null")) currentFile = null;
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u);
    if (hunk) { inHunk = true; lineNo = Number(hunk[1]); continue; }
    if (!inHunk || raw.startsWith("\\")) continue;
    if (raw.startsWith("+")) {
      if (currentFile) scanLine(raw.slice(1), currentFile, lineNo, findings);
      lineNo += 1;
    } else if (raw.startsWith(" ")) lineNo += 1;
  }
  return findings;
}

function scanUntracked(cwd, rel, findings) {
  let bytes;
  try { bytes = readFileSync(path.join(cwd, rel)); } catch { return 0; }
  if (bytes.includes(0)) return 0;
  const lines = bytes.toString("utf8").split(/\r?\n/u);
  lines.forEach((line, index) => scanLine(line, rel, index + 1, findings));
  return 1;
}

function diffScannedFiles(text) {
  const files = new Set(); let inHunk = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) { inHunk = false; continue; }
    if (!inHunk && raw.startsWith("+++ b/")) files.add(raw.slice(6));
    if (raw.startsWith("@@ ")) inHunk = true;
  }
  return files;
}

export function scanAddedLineLeaks({ cwd, baseSha, excludedRel = null }) {
  const diffs = [
    git(cwd, [...DETERMINISTIC_DIFF_FLAGS, "--unified=0", `${baseSha}...HEAD`]),
    git(cwd, [...DETERMINISTIC_DIFF_FLAGS, "--unified=0", "HEAD"]),
  ];
  const findings = diffs.flatMap((diff) => scanUnifiedDiffText(diff));
  const scannedPaths = new Set(diffs.flatMap((diff) => [...diffScannedFiles(diff)]));
  for (const rel of untrackedFiles(cwd, excludedRel)) if (scanUntracked(cwd, rel, findings) === 1) scannedPaths.add(rel);
  const seen = new Set();
  const unique = findings.filter((finding) => {
    const key = `${finding.file}\0${finding.line}\0${finding.ruleId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return { scannedFiles: scannedPaths.size, findingsCount: unique.length, findings: unique };
}

export function classifyFailure({ stage = "", checkId = "", timedOut = false, leakDetected = false, revoked = false }) {
  if (revoked) return "stale_verdict";
  if (leakDetected) return "lint_rule";
  if (timedOut === true) return "env_flake";
  const id = checkId.toLowerCase();
  if (stage === "contractCheck" || id.includes("frozen-migrations") || id.includes("contract")) return "contract_break";
  if (id.includes("typecheck")) return "type_error";
  if (id.includes("build") || id.includes("clippy") || id.includes("cargo")) return "compile_error";
  if (stage === "impactTest" || stage === "extraTest") return "test_fail";
  return "lint_rule";
}

const canonical = (value) => String(value ?? "").replaceAll("\\", "/").trim().replace(/\s+/gu, " ").toLowerCase();
export function computeFailureSignature({ failureClass, checkId, target }) {
  return sha256Hex(`${canonical(failureClass)}|${canonical(checkId)}|${canonical(target)}`);
}
