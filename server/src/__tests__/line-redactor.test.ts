import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as sanitize from "../services/bot-audit-sanitize.js";
import {
  LineRedactor,
  MAX_LINE_BYTES,
  OVERFLOW_GUARD_TAIL,
  OVERFLOW_MARKER,
  redactTextFingerprinted,
  secretFingerprint,
} from "../services/line-redactor.js";

interface RawVector { id: string; input?: string; inputParts?: string[]; expected: string }
interface RawStreamVector extends RawVector { chunkSizes: number[] }
interface TextVector { id: string; input: string; expected: string }
interface StreamVector extends TextVector { chunkSizes: number[] }
interface Fixture {
  version: number;
  textVectors: RawVector[];
  streamVectors: RawStreamVector[];
  overflowSpec: {
    maxLineBytes: number;
    guardTailBytes: number;
    marker: string;
    prefix: string;
    padUnit: string;
    straddleSecret: string;
    straddleStartByte: number;
    trailingSecret: string;
    resumeLine: string;
    resumeExpected: string;
  };
}

const rawFixture = JSON.parse(
  readFileSync(new URL("../../../tests/fixtures/redaction-fingerprint-vectors.json", import.meta.url), "utf8"),
) as Fixture;

// Vendor-shaped synthetic tokens are stored split in `inputParts` (joined with "" here) so no
// contiguous vendor-prefixed literal lives in git (GitHub Push Protection).
function resolveInput<T extends RawVector>(vector: T): T & { input: string } {
  const hasInput = vector.input !== undefined;
  const hasParts = vector.inputParts !== undefined;
  if (hasInput === hasParts) throw new Error(`vector ${vector.id}: exactly one of input/inputParts required`);
  return { ...vector, input: vector.input ?? vector.inputParts!.join("") };
}

const fixture = {
  ...rawFixture,
  textVectors: rawFixture.textVectors.map(resolveInput) as TextVector[],
  streamVectors: rawFixture.streamVectors.map(resolveInput) as StreamVector[],
};
const spec = fixture.overflowSpec;

function wholeLines(input: string): string {
  return input
    .split("\n")
    .map((line) => redactTextFingerprinted(line))
    .join("\n");
}

function streamed(input: string, chunkSize: number): string {
  const redactor = new LineRedactor();
  let out = "";
  for (let i = 0; i < input.length; i += chunkSize) out += redactor.push(input.slice(i, i + chunkSize));
  return out + redactor.flush();
}

function overlongLine(): string {
  const bytesBefore = spec.straddleStartByte;
  let line = spec.prefix;
  while (Buffer.byteLength(line) + spec.padUnit.length <= bytesBefore) line += spec.padUnit;
  line += " ".repeat(bytesBefore - Buffer.byteLength(line));
  line += `${spec.straddleSecret} ${spec.padUnit.repeat(40)}${spec.trailingSecret} tail`;
  return line;
}

describe("redaction fingerprint vectors", () => {
  it("pins the shared fixture contract", () => {
    expect(fixture.version).toBe(1);
    expect(spec.maxLineBytes).toBe(MAX_LINE_BYTES);
    expect(spec.guardTailBytes).toBe(OVERFLOW_GUARD_TAIL);
    expect(spec.marker).toBe(OVERFLOW_MARKER);
    expect(MAX_LINE_BYTES).toBe(65536);
  });

  it.each(fixture.textVectors.map((v) => [v.id, v] as const))("text vector %s", (_id, vector) => {
    expect(redactTextFingerprinted(vector.input)).toBe(vector.expected);
  });

  it("is idempotent on every text vector output", () => {
    for (const vector of fixture.textVectors) {
      expect(redactTextFingerprinted(vector.expected)).toBe(vector.expected);
    }
  });

  describe.each(fixture.streamVectors.map((v) => [v.id, v] as const))("stream vector %s", (_id, vector) => {
    it("whole-line redaction matches the expected output", () => {
      expect(wholeLines(vector.input)).toBe(vector.expected);
    });

    it.each(vector.chunkSizes)("chunk size %i produces identical output", (size) => {
      expect(streamed(vector.input, size)).toBe(vector.expected);
    });
  });
});

describe("secretFingerprint", () => {
  it("fingerprints a high-entropy token by UTF-8 byte length", () => {
    expect(secretFingerprint("Pässwörd1234567")).toMatch(/^<redacted: 17 chars, sha256 [0-9a-f]{8}>$/);
  });

  it("suppresses passwords, short secrets and low-entropy secrets", () => {
    expect(secretFingerprint("Zx9Qm2Lp7Vt4Rk8Wn3Bc", { kind: "password" })).toBe("[REDACTED]");
    expect(secretFingerprint("Ab3dEf6")).toBe("[REDACTED]");
    expect(secretFingerprint("a".repeat(20))).toBe("[REDACTED]");
    expect(secretFingerprint("1".repeat(20))).toBe("[REDACTED]");
    expect(secretFingerprint("")).toBe("[REDACTED]");
  });

  it("requires two character classes and sixteen bytes exactly at the boundary", () => {
    expect(secretFingerprint("abcdefgh12345678")).toMatch(/^<redacted: 16 chars/);
    expect(secretFingerprint("abcdefgh1234567")).toBe("[REDACTED]");
  });
});

describe("LineRedactor overflow", () => {
  const line = overlongLine();
  const leaked = ["SyntheticStraddle", "SyntheticTrailing", "pcp_term_Synthetic", "pwk_Synthetic"];

  it("builds a line that straddles the byte limit", () => {
    const secretStart = Buffer.byteLength(line.slice(0, line.indexOf(spec.straddleSecret)));
    expect(secretStart).toBeLessThan(MAX_LINE_BYTES);
    expect(secretStart + Buffer.byteLength(spec.straddleSecret)).toBeGreaterThan(MAX_LINE_BYTES);
    expect(Buffer.byteLength(line)).toBeGreaterThan(MAX_LINE_BYTES);
  });

  it.each([Number.MAX_SAFE_INTEGER, 4096, 1000])("emits no secret bytes with chunk size %i", (size) => {
    const redactor = new LineRedactor();
    let out = "";
    const input = `${line}\n`;
    for (let i = 0; i < input.length; i += Math.min(size, input.length)) out += redactor.push(input.slice(i, i + size));
    out += redactor.flush();
    expect(out.endsWith(`${OVERFLOW_MARKER}\n`)).toBe(true);
    expect(out.split(OVERFLOW_MARKER)).toHaveLength(2);
    for (const fragment of leaked) expect(out).not.toContain(fragment);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_LINE_BYTES - OVERFLOW_GUARD_TAIL + OVERFLOW_MARKER.length + 1);
  });

  it("resumes normal redaction after the next newline", () => {
    const redactor = new LineRedactor();
    const first = redactor.push(line);
    expect(first.endsWith(OVERFLOW_MARKER)).toBe(true);
    expect(redactor.push(` more ${spec.trailingSecret}`)).toBe("");
    const resumed = redactor.push(`\n${spec.resumeLine}\n`);
    expect(resumed).toBe(`\n${spec.resumeExpected}\n`);
    expect(redactor.flush()).toBe("");
  });

  it("never emits the discarded tail on flush", () => {
    const redactor = new LineRedactor();
    redactor.push(line);
    expect(redactor.flush()).toBe("");
    expect(redactor.push(`${spec.resumeLine}\n`)).toBe(`${spec.resumeExpected}\n`);
  });

  it("cuts at offset zero when an overlong line has no whitespace", () => {
    const redactor = new LineRedactor();
    expect(redactor.push("x".repeat(MAX_LINE_BYTES + 1))).toBe(OVERFLOW_MARKER);
  });

  it("does not overflow a line of exactly the maximum byte length", () => {
    const redactor = new LineRedactor();
    const exact = "x".repeat(MAX_LINE_BYTES);
    expect(redactor.push(`${exact}\n`)).toBe(`${exact}\n`);
  });
});

describe("bot-audit-sanitize compatibility", () => {
  it("re-exports the fingerprinting redactor and keeps legacy helpers", () => {
    expect(sanitize.LineRedactor).toBe(LineRedactor);
    expect(sanitize.redactTextFingerprinted).toBe(redactTextFingerprinted);
    expect(sanitize.secretFingerprint).toBe(secretFingerprint);
    expect(sanitize.redactSecretText("Bearer abc123")).toBe("Bearer [REDACTED]");
    expect(sanitize.sanitizeAuditDetails({ token: "x", note: "pcp_term_abc" })).toEqual({
      token: "[REDACTED]",
      note: "[REDACTED]",
    });
  });
});
