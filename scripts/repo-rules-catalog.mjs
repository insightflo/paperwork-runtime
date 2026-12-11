// Rule catalog for scripts/check-repo-rules.mjs.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT AND Apache-2.0
// Portions adapted from get-bb/bb (scripts/check-repo-rules.mjs @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
//
// The `no-secret-format-in-logs` rule is adapted from facebookincubator/muse-gadget-sdk
// (zephyr/tools/check_log_secrets.py @ 9375b45988fd), Copyright (c) Meta Platforms, Inc. and
// affiliates, licensed under the Apache License, Version 2.0 (http://www.apache.org/licenses/LICENSE-2.0).
// Modified (Apache-2.0 §4(b)): ported from C/Python to a JavaScript scanner for Rust and TypeScript
// log macros/calls, with string-literal stripping, null-check/sanitizer allowlists and cfg(test) removal.
// See THIRD_PARTY_LICENSES.md §6.

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|test|tests)\//u;
const inUi = (rel) => rel.startsWith("ui/src/");
const inUiSource = (rel) => inUi(rel) && /\.(ts|tsx)$/u.test(rel) && !TEST_FILE.test(rel);

// ---- literal-aware lexer helpers (Rust when `rs`, otherwise JS/TS) ----
const isId = (c) => c !== undefined && /[\w$]/u.test(c);
/** Exclusive end of the string/char/template literal starting at `i`, or `i` when none starts there. */
function literalEnd(t, i, rs) {
  const c = t[i];
  if (rs && c === "r") {
    const m = /^r(#*)"/u.exec(t.slice(i, i + 12));
    if (!m || (isId(t[i - 1]) && t[i - 1] !== "b")) return i;
    const e = t.indexOf(`"${m[1]}`, i + m[0].length);
    return e < 0 ? t.length : e + 1 + m[1].length;
  }
  if (rs && c === "'") {
    const m = /^'(?:\\.[^']*|[^\\'])'/u.exec(t.slice(i, i + 12));
    return m ? i + m[0].length : i;
  }
  if (c !== '"' && (rs || (c !== "'" && c !== "`"))) return i;
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === "\\") j++;
    else if (t[j] === c) return j + 1;
    else if (c === "`" && t[j] === "$" && t[j + 1] === "{") j = closeAt(t, j + 1, rs);
  }
  return t.length;
}

/** Index of the bracket closing the one at `i`, skipping literals. */
function closeAt(t, i, rs) {
  let depth = 0;
  for (let j = i; j < t.length; j++) {
    const e = literalEnd(t, j, rs);
    if (e > j) j = e - 1;
    else if ("([{".includes(t[j])) depth++;
    else if (")]}".includes(t[j]) && --depth === 0) return j;
  }
  return t.length;
}

const blank = (s) => s.replace(/[^\n]/gu, " ");
function maskComments(t, rs) {
  let out = "";
  for (let i = 0; i < t.length; ) {
    const e = literalEnd(t, i, rs);
    if (e > i) (out += t.slice(i, e)), (i = e);
    else if (t[i] === "/" && (t[i + 1] === "/" || t[i + 1] === "*")) {
      const end = t[i + 1] === "/" ? t.indexOf("\n", i) : t.indexOf("*/", i + 2) + 2;
      const stop = end <= 1 ? t.length : end;
      (out += blank(t.slice(i, stop))), (i = stop);
    } else out += t[i++];
  }
  return out;
}

/** Blank `#[cfg(test)]` / `#[test]` items so test-only logging never counts. */
function stripRustTests(t) {
  const re = /#\[(?:cfg\(test\)|test)\]/gu;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const from = m.index + m[0].length;
    const rest = t.slice(from).search(/[{;]/u);
    if (rest < 0) break;
    const end = t[from + rest] === ";" ? from + rest + 1 : closeAt(t, from + rest, true) + 1;
    t = t.slice(0, m.index) + blank(t.slice(m.index, end)) + t.slice(end);
    re.lastIndex = m.index;
  }
  return t;
}

// ---- secret-shaped identifier analysis ----
const SECRET_WORDS = new Set(["token", "tokens", "secret", "secrets", "password", "passwd", "passphrase", "pkcs8", "bearer", "authorization", "dpop", "psk", "credential", "credentials"]);
const BENIGN_EXACT = new Set(["len", "length", "is_some", "is_none", "is_empty", "token_count", "max_tokens", "input_tokens", "output_tokens", "cached_input_tokens"]);
const BENIGN_SUFFIX = /(?:^|_)(?:count|len|length|ms|ttl|at|id|name|kind|mode|status|error|code|path|file|header|prefix|url)$/u;
const SANITIZERS = ["redact_secrets", "redact_sensitive", "redact_text_fingerprinted", "secret_fingerprint", "mask_secret_token", "sha256_hex", "redactSecretText", "redactAuditSecrets", "redactTextFingerprinted", "secretFingerprint", "sanitizeAuditDetails", "redactEventPayload", "describeUnreachableServer", "Boolean"];
const SANITIZER_CALL = new RegExp(`\\b(?:${SANITIZERS.join("|")})\\s*\\(`, "u");
const CHAIN = "[A-Za-z_$][\\w$]*(?:\\s*(?:\\?\\.|\\.|::)\\s*[A-Za-z_$][\\w$]*)*";
const NULL_CHECK = new RegExp(`!!\\s*${CHAIN}|${CHAIN}\\s*[!=]==?\\s*(?:null|undefined)\\b|\\b(?:null|undefined)\\s*[!=]==?\\s*${CHAIN}`, "gu");
const snake = (s) => s.replace(/([a-z\d])([A-Z])/gu, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2").toLowerCase();
const isBenign = (s) => BENIGN_EXACT.has(s) || s.startsWith("has_") || BENIGN_SUFFIX.test(s);
const isSecret = (s) => s.split("_").some((w) => SECRET_WORDS.has(w)) || /(?:^|_)(?:api|private|hmac|signing)_key(?:_|$)/u.test(s);

/** Code with literals blanked plus every interpolated expression ({ident} captures, `${expr}`). */
function exprs(arg, rs) {
  let code = "";
  const sub = [];
  for (let i = 0; i < arg.length; ) {
    const e = literalEnd(arg, i, rs);
    if (e === i) {
      code += arg[i++];
      continue;
    }
    const lit = arg.slice(i, e);
    if (rs) for (const m of lit.matchAll(/(?<!\{)\{\s*([A-Za-z_]\w*)\s*(?::[^{}]*)?\}/gu)) sub.push(m[1]);
    else if (lit[0] === "`") {
      for (let j = lit.indexOf("${"); j >= 0; j = lit.indexOf("${", j + 1)) {
        const c = closeAt(lit, j + 1, rs);
        sub.push(lit.slice(j + 2, c));
        j = c;
      }
    }
    (code += " "), (i = e);
  }
  return [code, ...sub.flatMap((s) => exprs(s, rs))];
}

function leaks(arg, rs) {
  const out = [];
  for (let code of exprs(arg.replace(/^[\w.]+\s*=(?![=>])\s*/u, ""), rs)) {
    for (let m = SANITIZER_CALL.exec(code); m; m = SANITIZER_CALL.exec(code)) {
      code = `${code.slice(0, m.index)} ${code.slice(closeAt(code, m.index + m[0].length - 1, rs) + 1)}`;
    }
    for (const [chain] of code.replace(NULL_CHECK, " ").matchAll(new RegExp(CHAIN, "gu"))) {
      const segs = chain.split(/\s*(?:\?\.|\.|::)\s*/u).map(snake);
      if (!isBenign(segs.at(-1)) && segs.some(isSecret)) out.push(chain);
    }
  }
  return out;
}

const RS_LOG = /\b(?:e?print(?:ln)?|(?:tracing::|log::)?(?:info|warn|error|debug|trace))!\s*\(/gu;
const JS_LOG = /\b(?:console\.(?:log|warn|error|info|debug)|logger\.(?:info|warn|error|debug|trace|fatal))\s*\(/gu;

/** Secret-shaped values passed to log macros/calls; returns `{ line, match }[]`. */
function scanSecretLogs(source, rel) {
  const rs = rel.endsWith(".rs");
  const text = rs ? stripRustTests(maskComments(source, true)) : maskComments(source, false);
  const re = new RegExp(rs ? RS_LOG : JS_LOG);
  const hits = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = m.index + m[0].length - 1;
    const close = closeAt(text, open, rs);
    const line = text.slice(0, m.index).split("\n").length;
    let from = open + 1;
    for (let j = open + 1; j <= close; j++) {
      const e = literalEnd(text, j, rs);
      if (e > j) j = e - 1;
      else if ("([{".includes(text[j])) j = closeAt(text, j, rs);
      else if (text[j] === "," || j === close) {
        for (const match of leaks(text.slice(from, j), rs)) hits.push({ line, match });
        from = j + 1;
      }
    }
    re.lastIndex = close + 1;
  }
  return hits;
}

export const RULES = [
  {
    id: "no-css-scope",
    files: (rel) => (inUi(rel) || rel.startsWith("packages/plugins/sdk/src/")) && /\.(css|ts|tsx)$/u.test(rel) && !TEST_FILE.test(rel),
    pattern: /@scope\b/gu,
    message: "CSS @scope causes severe WebKit style-recalculation costs. Confine styles with zero-specificity :where(<roots>) selector arms instead.",
  },
  {
    id: "no-arbitrary-text-size",
    files: inUiSource,
    pattern: /\btext-\[\d+(?:\.\d+)?px\]/gu,
    message: "Arbitrary pixel text size. Use a typography token (text-xs, text-sm, text-base, ...) so scales stay consistent.",
  },
  {
    id: "no-direct-radix-dialog",
    files: (rel) => inUiSource(rel) && rel !== "ui/src/components/ui/dialog.tsx",
    pattern: /from\s+["']@radix-ui\/react-dialog["']/gu,
    message: "Import dialogs from ui/src/components/ui/dialog.tsx instead of @radix-ui/react-dialog directly.",
  },
  {
    id: "no-raw-inner-html-in-ui",
    files: (rel) => inUiSource(rel) && !/(^|\/)MarkdownBody\.tsx$/u.test(rel),
    pattern: /dangerouslySetInnerHTML/gu,
    message: "dangerouslySetInnerHTML is only allowed in allowlisted sanitized renderers (MarkdownBody.tsx).",
  },
  {
    id: "no-mocked-drizzle-in-integration",
    files: (rel) => rel.startsWith("server/src/__tests__/") && /\.test\.[cm]?[jt]sx?$/u.test(rel),
    pattern: /vi\.mock\(\s*["'](?:drizzle-orm|@paperwork\/db)["']/gu,
    message: "Do not mock the database layer in server tests. Use the embedded PostgreSQL test helpers with real migrations.",
  },
  {
    id: "no-secret-format-in-logs",
    files: (rel) => !TEST_FILE.test(rel) && /^(?:crates\/|apps\/paperwork-bot-desktop\/src-tauri\/src\/).+\.rs$|^(?:server|cli)\/src\/.+\.[jt]s$|^packages\/.+\.[jt]s$/u.test(rel),
    scanFile: scanSecretLogs,
    message: "Secret-shaped value passed to a log call. Log a presence flag, length, or redact/fingerprint it first (redact_secrets, secretFingerprint, ...).",
  },
];
