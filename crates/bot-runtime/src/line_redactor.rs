// Portions adapted from facebookincubator/muse-gadget-sdk (esp32/tools/redact.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0

//! Fail-closed, stream-safe secret redaction, byte-identical to `server/src/services/line-redactor.ts`.
//! A secret becomes its UTF-8 byte length plus a SHA-256 prefix, never any of its characters; passwords,
//! short and low-entropy secrets collapse to `[REDACTED]` so the fingerprint is never a guessing oracle.
//! Shared vectors: `tests/fixtures/redaction-fingerprint-vectors.json`. The matchers are hand-written
//! scanners that mirror the JavaScript regex semantics (leftmost, greedy, ASCII-only case folding).
use ring::digest;

pub const MAX_LINE_BYTES: usize = 64 * 1024;
pub const OVERFLOW_GUARD_TAIL: usize = 256;
pub const OVERFLOW_MARKER: &str = "[unscanned:line_overflow]";
const PLAIN_REDACTED: &str = "[REDACTED]";
const MIN_FINGERPRINT_BYTES: usize = 16;
const MIN_CHAR_CLASSES: usize = 2;

fn distinct_char_classes(value: &str) -> usize {
    let class = |c: char| match c { 'a'..='z' => 0, 'A'..='Z' => 1, '0'..='9' => 2, _ => 3 };
    (0..4).filter(|k| value.chars().any(|c| class(c) == *k)).count()
}

/// UTF-8 byte length plus an 8-hex SHA-256 prefix, or `[REDACTED]` for passwords, short and low-entropy values.
pub fn secret_fingerprint(value: &str, is_password_kind: bool) -> String {
    if is_password_kind || value.len() < MIN_FINGERPRINT_BYTES || distinct_char_classes(value) < MIN_CHAR_CLASSES {
        return PLAIN_REDACTED.to_string();
    }
    let hex: String = digest::digest(&digest::SHA256, value.as_bytes()).as_ref()[..4].iter().map(|b| format!("{b:02x}")).collect();
    format!("<redacted: {} chars, sha256 {}>", value.len(), hex)
}

type Chars<'a> = &'a [char];

/// JavaScript `\s`.
fn js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
        | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
fn key_char(c: char) -> bool { c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') }
fn tok_char(c: char) -> bool { c.is_ascii_alphanumeric() || matches!(c, '_' | '-') }
fn bare_char(c: char) -> bool { !js_space(c) && !matches!(c, '"' | '\'' | ',' | ';' | '&') }
fn bearer_char(c: char) -> bool { !js_space(c) && !matches!(c, '"' | '\'' | ',' | ';') }
fn at(s: Chars, i: usize) -> Option<char> { s.get(i).copied() }
/// End index of the maximal run of `f`-chars starting at `i` (`i` itself when empty).
fn run(s: Chars, i: usize, f: fn(char) -> bool) -> usize { i + s.get(i..).map_or(0, |t| t.iter().take_while(|c| f(**c)).count()) }
/// End index when `word` matches at `i`, ASCII case-insensitively.
fn ci_at(s: Chars, i: usize, word: &str) -> Option<usize> {
    let end = i + word.len();
    (s.get(i..end)?.iter().zip(word.chars()).all(|(a, b)| a.to_ascii_lowercase() == b)).then_some(end)
}
fn lit_at(s: Chars, i: usize, word: &str) -> Option<usize> {
    let end = i + word.chars().count();
    (s.get(i..end)?.iter().copied().eq(word.chars())).then_some(end)
}
fn already_redacted(value: &str) -> bool { value.starts_with("<redacted:") || value.starts_with("[REDACTED]") }
fn not_tok_before(s: Chars, i: usize) -> bool { i == 0 || !tok_char(s[i - 1]) }

/// Replaces every non-overlapping match of `matcher` (returning `(end, replacement)`) like `String.replace(/g)`.
fn replace_all(input: &str, matcher: impl Fn(Chars, usize) -> Option<(usize, String)>) -> String {
    let s: Vec<char> = input.chars().collect();
    let (mut out, mut i) = (String::with_capacity(input.len()), 0);
    while i < s.len() {
        match matcher(&s, i) {
            Some((end, replacement)) => { out.push_str(&replacement); i = end; }
            None => { out.push(s[i]); i += 1; }
        }
    }
    out
}

fn keyword_end(s: Chars, k: usize) -> Option<usize> {
    ["token", "secret", "password", "passwd", "passphrase", "psk"].iter().find_map(|w| ci_at(s, k, w)).or_else(|| {
        let e = ci_at(s, k, "api")?;
        ci_at(s, e + usize::from(matches!(at(s, e), Some('_' | '-'))), "key")
    })
}

fn password_key(head: Chars) -> bool {
    (0..head.len()).any(|k| {
        ["password", "passwd", "passphrase", "psk"].iter().filter_map(|w| ci_at(head, k, w)).any(|e| {
            [ci_at(head, e, "_hex"), Some(e)].into_iter().flatten().any(|c| {
                let j = c + head[c..].iter().take_while(|x| js_space(**x) || matches!(**x, '"' | '\'')).count();
                matches!(at(head, j), Some(':' | '='))
            })
        })
    })
}

#[derive(Clone, Copy, PartialEq)]
enum Quote { Double, Single, Bare }

/// Value alternatives of the assignment regex: `"..."`, `'...'` (escape-aware, closing quote optional) or a bare run.
fn assignment_value(s: Chars, i: usize) -> Option<(Quote, usize, usize)> {
    for (q, kind) in [('"', Quote::Double), ('\'', Quote::Single)] {
        if at(s, i) != Some(q) { continue; }
        let mut j = i + 1;
        loop {
            match at(s, j) {
                Some('\\') if at(s, j + 1).is_some_and(|n| !matches!(n, '\n' | '\r' | '\u{2028}' | '\u{2029}')) => j += 2,
                Some(c) if c != q && c != '\\' && c != '\r' && c != '\n' => j += 1,
                _ => break,
            }
        }
        if j > i + 1 { return Some((kind, i + 1, j)); }
    }
    if let Some(e) = ci_at(s, i, "bearer") {
        let w = run(s, e, js_space);
        if w > e && run(s, w, bare_char) > w { return Some((Quote::Bare, i, run(s, w, bare_char))); }
    }
    let r = run(s, i, bare_char);
    (r > i).then_some((Quote::Bare, i, r))
}

/// After the keyword: optional `_hex`, optional quote, `\s*[:=]\s*`, then the value. Returns `(head_end, value)`.
fn assignment_tail(s: Chars, key_end: usize) -> Option<(usize, (Quote, usize, usize))> {
    [ci_at(s, key_end, "_hex"), Some(key_end)].into_iter().flatten().find_map(|e| {
        let j = run(s, e + usize::from(matches!(at(s, e), Some('"' | '\''))), js_space);
        if !matches!(at(s, j), Some(':' | '=')) { return None; }
        let head_end = run(s, j + 1, js_space);
        assignment_value(s, head_end).map(|v| (head_end, v))
    })
}

fn assignment_at(s: Chars, i: usize) -> Option<(usize, String)> {
    let start = i + usize::from(matches!(at(s, i), Some('"' | '\'')));
    let prefix = s.get(start..).map_or(0, |t| t.iter().take(48).take_while(|c| key_char(**c)).count());
    let (head_end, (kind, vs, ve)) = (0..=prefix).rev().find_map(|p| assignment_tail(s, keyword_end(s, start + p)?))?;
    let close = matches!(kind, Quote::Double | Quote::Single) && at(s, ve).is_some_and(|c| c == if kind == Quote::Double { '"' } else { '\'' });
    let end = ve + usize::from(close);
    let text = |a: usize, b: usize| s[a..b].iter().collect::<String>();
    let value = text(vs, ve);
    if value.is_empty() || already_redacted(&value) { return Some((end, text(i, end))); }
    let masked = secret_fingerprint(&value, password_key(&s[i..head_end]));
    let quote = match kind { Quote::Double => "\"", Quote::Single => "'", Quote::Bare => "" };
    Some((end, format!("{}{}{}{}", text(i, head_end), quote, masked, if close { quote } else { "" })))
}

fn bearer_at(s: Chars, i: usize) -> Option<(usize, String)> {
    if i > 0 && (s[i - 1].is_ascii_alphanumeric() || s[i - 1] == '_') { return None; }
    let e = ci_at(s, i, "bearer")?;
    let w = run(s, e, js_space);
    let r = run(s, w, bearer_char);
    if w == e || r == w { return None; }
    let value: String = s[w..r].iter().collect();
    let head: String = s[i..w].iter().collect();
    Some((r, if already_redacted(&value) { head + &value } else { head + &secret_fingerprint(&value, false) }))
}

fn jwt_end(s: Chars, i: usize) -> Option<usize> {
    if !not_tok_before(s, i) { return None; }
    let a = run(s, lit_at(s, i, "eyJ")?, tok_char);
    if a - (i + 3) < 8 || at(s, a) != Some('.') { return None; }
    let b = run(s, a + 1, tok_char);
    if b - (a + 1) < 8 { return None; }
    Some(if at(s, b) == Some('.') { run(s, b + 1, tok_char) } else { b })
}

fn prefixed_end(s: Chars, i: usize) -> Option<usize> {
    if !not_tok_before(s, i) { return None; }
    let alnum: fn(char) -> bool = |c| c.is_ascii_alphanumeric();
    let alnum_us: fn(char) -> bool = |c| c.is_ascii_alphanumeric() || c == '_';
    let alnum_dash: fn(char) -> bool = |c| c.is_ascii_alphanumeric() || c == '-';
    let alt = |e: Option<usize>, f: fn(char) -> bool, min: usize| e.map(|e| (e, run(s, e, f))).filter(|(e, r)| r - e >= min).map(|(_, r)| r);
    let var = |pre: &str, set: &str, post: char| {
        let e = lit_at(s, i, pre)?;
        (at(s, e).is_some_and(|c| set.contains(c)) && at(s, e + 1) == Some(post)).then_some(e + 2)
    };
    alt(lit_at(s, i, "pcp_term_"), tok_char, 1)
        .or_else(|| alt(lit_at(s, i, "pcp_bot_"), tok_char, 1))
        .or_else(|| alt(lit_at(s, i, "pcp_"), tok_char, 16))
        .or_else(|| alt(lit_at(s, i, "pwk_"), tok_char, 1))
        .or_else(|| alt(lit_at(s, i, "sk-"), tok_char, 16))
        .or_else(|| alt(var("gh", "pousr", '_'), alnum, 16))
        .or_else(|| alt(lit_at(s, i, "github_pat_"), alnum_us, 16))
        .or_else(|| alt(var("xox", "abprs", '-'), alnum_dash, 10))
        .or_else(|| lit_at(s, i, "AKIA").filter(|e| run(s, *e, |c| c.is_ascii_uppercase() || c.is_ascii_digit()) - e >= 16).map(|e| e + 16))
}

/// Replaces every secret in `input` with its fingerprint; byte-identical to the TypeScript `redactTextFingerprinted`.
pub fn redact_text_fingerprinted(input: &str) -> String {
    if input.is_empty() { return String::new(); }
    let fingerprint = |s: Chars, i: usize, end: Option<usize>| end.map(|e| (e, secret_fingerprint(&s[i..e].iter().collect::<String>(), false)));
    let step1 = replace_all(input, assignment_at);
    let step2 = replace_all(&step1, bearer_at);
    let step3 = replace_all(&step2, |s, i| fingerprint(s, i, jwt_end(s, i)));
    replace_all(&step3, |s, i| fingerprint(s, i, prefixed_end(s, i)))
}

/// Byte offset of the last whitespace starting within the guarded limit, else 0 (never cuts mid-token).
fn overflow_cut(buf: &str) -> usize {
    let limit = MAX_LINE_BYTES - OVERFLOW_GUARD_TAIL;
    buf.char_indices().take_while(|(pos, _)| *pos <= limit).filter(|(_, c)| js_space(*c)).map(|(pos, _)| pos).last().unwrap_or(0)
}

/// Redacts a chunked stream line by line so a secret split across chunks is still caught. A line longer than
/// [`MAX_LINE_BYTES`] is never scanned past the cut: the prefix is redacted, the marker is emitted and the rest
/// of that line is discarded until the next newline (`flush` emits nothing while discarding).
#[derive(Debug, Default)]
pub struct LineRedactor {
    buf: String,
    discarding_overflow_line: bool,
}

impl LineRedactor {
    pub fn new() -> Self { Self::default() }

    pub fn push(&mut self, chunk: &str) -> String {
        let (mut out, mut rest) = (String::new(), chunk);
        while !rest.is_empty() {
            let nl = rest.find('\n');
            if self.discarding_overflow_line {
                let Some(n) = nl else { return out };
                self.discarding_overflow_line = false;
                out.push('\n');
                rest = &rest[n + 1..];
                continue;
            }
            self.buf.push_str(&rest[..nl.unwrap_or(rest.len())]);
            if self.buf.len() > MAX_LINE_BYTES {
                out.push_str(&self.overflow());
                rest = nl.map_or("", |n| &rest[n..]);
                continue;
            }
            let Some(n) = nl else { break };
            out.push_str(&redact_text_fingerprinted(&std::mem::take(&mut self.buf)));
            out.push('\n');
            rest = &rest[n + 1..];
        }
        out
    }

    pub fn flush(&mut self) -> String {
        let buf = std::mem::take(&mut self.buf);
        let out = if self.discarding_overflow_line { String::new() } else { redact_text_fingerprinted(&buf) };
        self.discarding_overflow_line = false;
        out
    }

    fn overflow(&mut self) -> String {
        let buf = std::mem::take(&mut self.buf);
        self.discarding_overflow_line = true;
        redact_text_fingerprinted(&buf[..overflow_cut(&buf)]) + OVERFLOW_MARKER
    }
}

/// Redacts captured child output (lossy UTF-8) through one [`LineRedactor`] (`push` + `flush`).
pub fn redact_output_bytes(bytes: &[u8]) -> String {
    let mut redactor = LineRedactor::new();
    redactor.push(&String::from_utf8_lossy(bytes)) + &redactor.flush()
}
