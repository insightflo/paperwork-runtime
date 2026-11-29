import { describe, expect, it } from "vitest";
import { buildCanonicalCacheKey, canonicalizeJsonValue } from "../services/cache-key-canonicalizer.js";

describe("cache-key-canonicalizer", () => {
  it("serializes nested objects invariantly across key order", () => {
    const left = { z: 1, a: { d: true, b: [{ y: "s", x: null }] } };
    const right = { a: { b: [{ x: null, y: "s" }], d: true }, z: 1 };

    expect(canonicalizeJsonValue(left)).toBe(canonicalizeJsonValue(right));
    expect(canonicalizeJsonValue(left)).toBe('{"a":{"b":[{"x":null,"y":"s"}],"d":true},"z":1}');
  });

  it("omits object properties whose value is undefined", () => {
    expect(canonicalizeJsonValue({
      keep: 1,
      omit: undefined,
      nested: { omit: undefined, keep: "x" },
    })).toBe('{"keep":1,"nested":{"keep":"x"}}');
  });

  it("preserves array order and serializes undefined entries as null", () => {
    expect(canonicalizeJsonValue(["a", 1, true])).toBe('["a",1,true]');
    expect(canonicalizeJsonValue(["a", 1, true])).not.toBe(canonicalizeJsonValue([1, "a", true]));
    expect(canonicalizeJsonValue([undefined, "x"])).toBe('[null,"x"]');
  });

  it("normalizes negative zero and non-finite numbers", () => {
    expect(canonicalizeJsonValue(-0)).toBe("0");
    expect(canonicalizeJsonValue({
      negativeZero: -0,
      nan: NaN,
      infinity: Infinity,
      negativeInfinity: -Infinity,
    })).toBe('{"infinity":null,"nan":null,"negativeInfinity":null,"negativeZero":0}');
  });

  it("isolates keys by namespace and version", () => {
    const payload = { a: 1 };
    const base = buildCanonicalCacheKey("alpha", payload, "v1");

    expect(buildCanonicalCacheKey("beta", payload, "v1").key).not.toBe(base.key);
    expect(buildCanonicalCacheKey("alpha", payload, "v2").key).not.toBe(base.key);
    expect(buildCanonicalCacheKey(" alpha ", payload, " v1 ").key).toBe(base.key);
    expect(buildCanonicalCacheKey(" ", payload, " ").key).toBe(
      buildCanonicalCacheKey("default", payload, "v1").key,
    );
  });

  it("does not collide when namespace and version contain colons", () => {
    const payload = { same: true };
    const left = buildCanonicalCacheKey("a:b", payload, "c");
    const right = buildCanonicalCacheKey("a", payload, "b:c");

    expect(left.sha256).not.toBe(right.sha256);
    expect(left.key).not.toBe(right.key);
  });

  it("returns deterministic canonical JSON, sha256, and key formats", () => {
    const payload = { z: 1, a: "x" };
    const result = buildCanonicalCacheKey("cache", payload);

    expect(result.canonicalJson).toBe('{"a":"x","z":1}');
    expect(result.sha256).toBe("718d8311c04fb75d142e5ea907391eace041c3d946c546236928124164c9c87a");
    expect(result.key).toBe("cache:v1:718d8311c04fb75d142e5ea907391eac");
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.key).toMatch(/^cache:v1:[0-9a-f]{32}$/);
    expect(buildCanonicalCacheKey("cache", payload)).toEqual(result);
  });
});
