// Portions adapted from facebookincubator/muse-gadget-sdk (esp32/tools/redact.py @ 9375b45988fd) under Apache-2.0.
// Copyright (c) Meta Platforms, Inc. and affiliates. — see THIRD_PARTY_LICENSES.md §6 and licenses/Apache-2.0.txt.
// Modified for Paperwork Runtime (licensed derivative adaptation under Apache-2.0 §4(b)).
// SPDX-License-Identifier: AGPL-3.0-only AND Apache-2.0
import { createHash } from "node:crypto";

/**
 * Fail-closed, stream-safe secret redaction. A secret becomes its UTF-8 byte length plus a
 * SHA-256 prefix, never any of its characters. Passwords, short secrets and low-entropy secrets
 * collapse to a plain `[REDACTED]` so the fingerprint can never act as a guessing oracle.
 * Shared vectors: tests/fixtures/redaction-fingerprint-vectors.json.
 */
export const MAX_LINE_BYTES = 64 * 1024;
export const OVERFLOW_GUARD_TAIL = 256;
export const OVERFLOW_MARKER = "[unscanned:line_overflow]";

const MIN_FINGERPRINT_BYTES = 16;
const MIN_CHAR_CLASSES = 2;
const CHAR_CLASSES = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/];
const PLAIN_REDACTED = "[REDACTED]";

export interface SecretFingerprintOptions {
  kind?: "password" | "token";
}

export function secretFingerprint(value: string, opts?: SecretFingerprintOptions): string {
  if (opts?.kind === "password") return PLAIN_REDACTED;
  const byteLen = Buffer.byteLength(value, "utf8");
  if (byteLen < MIN_FINGERPRINT_BYTES) return PLAIN_REDACTED;
  if (CHAR_CLASSES.filter((re) => re.test(value)).length < MIN_CHAR_CLASSES) return PLAIN_REDACTED;
  const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
  return `<redacted: ${byteLen} chars, sha256 ${digest}>`;
}

const SECRET_KEY =
  "[A-Za-z0-9_.-]{0,48}(?:token|secret|password|passwd|passphrase|psk|api[_-]?key|apikey)(?:_hex)?";
const PASSWORD_KEY = /(?:password|passwd|passphrase|psk)(?:_hex)?["'\s]*[:=]/i;
const ALREADY_REDACTED = /^(?:<redacted:|\[REDACTED\])/;

// key=value, key: value, "key": "value" and key='value'; an unterminated quoted value runs to its line end.
const SECRET_ASSIGNMENT = new RegExp(
  `(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)(?:"((?:[^"\\\\\\r\\n]|\\\\.)+)("?)|'((?:[^'\\\\\\r\\n]|\\\\.)+)('?)|((?:Bearer\\s+)?[^\\s"',;&]+))`,
  "gi",
);
const BEARER = /\b(Bearer\s+)([^\s"',;]+)/gi;
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g;
const PREFIXED_TOKEN = new RegExp(
  "(?<![A-Za-z0-9_-])(?:" +
    [
      "pcp_(?:term_|bot_)[A-Za-z0-9_-]+",
      "pcp_[A-Za-z0-9_-]{16,}",
      "pwk_[A-Za-z0-9_-]+",
      "sk-[A-Za-z0-9_-]{16,}",
      "gh[pousr]_[A-Za-z0-9]{16,}",
      "github_pat_[A-Za-z0-9_]{16,}",
      "xox[abprs]-[A-Za-z0-9-]{10,}",
      "AKIA[0-9A-Z]{16}",
    ].join("|") +
    ")",
  "g",
);

function maskAssignment(match: string, head: string, dq?: string, dqEnd?: string, sq?: string, sqEnd?: string, bare?: string): string {
  const kind = PASSWORD_KEY.test(head) ? "password" : "token";
  const value = dq ?? sq ?? bare ?? "";
  if (!value || ALREADY_REDACTED.test(value)) return match;
  const masked = secretFingerprint(value, { kind });
  if (dq !== undefined) return `${head}"${masked}${dqEnd ?? ""}`;
  if (sq !== undefined) return `${head}'${masked}${sqEnd ?? ""}`;
  return head + masked;
}

export function redactTextFingerprinted(input: string): string {
  if (!input) return input;
  return input
    .replace(SECRET_ASSIGNMENT, maskAssignment)
    .replace(BEARER, (match, head: string, value: string) =>
      ALREADY_REDACTED.test(value) ? match : head + secretFingerprint(value),
    )
    .replace(JWT, (value) => secretFingerprint(value))
    .replace(PREFIXED_TOKEN, (value) => secretFingerprint(value));
}

function utf8Width(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

/** Char index of the last whitespace whose byte offset is within the guarded limit, else 0 (never mid-token). */
function overflowCut(buf: string): number {
  const limit = MAX_LINE_BYTES - OVERFLOW_GUARD_TAIL;
  let bytes = 0;
  let cut = 0;
  for (let i = 0; i < buf.length && bytes <= limit; ) {
    const codePoint = buf.codePointAt(i) as number;
    if (/\s/.test(String.fromCodePoint(codePoint))) cut = i;
    bytes += utf8Width(codePoint);
    i += codePoint > 0xffff ? 2 : 1;
  }
  return cut;
}

/**
 * Redacts a chunked stream line by line so a secret split across chunks is still caught.
 * A line longer than MAX_LINE_BYTES is never scanned past the cut: the prefix is redacted, the marker
 * is emitted, and the rest of that line is discarded until the next newline.
 */
export class LineRedactor {
  private buf = "";
  private bufBytes = 0;
  private discardingOverflowLine = false;

  push(chunk: string): string {
    let out = "";
    let rest = chunk;
    while (rest.length > 0) {
      const nl = rest.indexOf("\n");
      if (this.discardingOverflowLine) {
        if (nl < 0) return out;
        this.discardingOverflowLine = false;
        out += "\n";
        rest = rest.slice(nl + 1);
        continue;
      }
      const segment = nl < 0 ? rest : rest.slice(0, nl);
      this.buf += segment;
      this.bufBytes += Buffer.byteLength(segment, "utf8");
      if (this.bufBytes > MAX_LINE_BYTES && Buffer.byteLength(this.buf, "utf8") > MAX_LINE_BYTES) {
        out += this.overflow();
        rest = nl < 0 ? "" : rest.slice(nl);
        continue;
      }
      if (nl < 0) break;
      out += redactTextFingerprinted(this.buf) + "\n";
      this.reset();
      rest = rest.slice(nl + 1);
    }
    return out;
  }

  flush(): string {
    const out = this.discardingOverflowLine ? "" : redactTextFingerprinted(this.buf);
    this.reset();
    this.discardingOverflowLine = false;
    return out;
  }

  private overflow(): string {
    const out = redactTextFingerprinted(this.buf.slice(0, overflowCut(this.buf))) + OVERFLOW_MARKER;
    this.reset();
    this.discardingOverflowLine = true;
    return out;
  }

  private reset(): void {
    this.buf = "";
    this.bufBytes = 0;
  }
}
