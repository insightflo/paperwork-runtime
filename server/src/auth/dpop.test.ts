// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DPOP_MAX_CLOCK_SKEW_SECONDS, DpopReplayCache, dpopAccessTokenHash, dpopJwkThumbprint, isValidDpopJkt,
  normalizeDpopHtu, verifyDpopProof,
} from "./dpop.js";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const URL_ = "https://paperwork.example/api/endpoints/dev-1/heartbeat";
const TOKEN = "device-token-0123456789";
const NOW = 1_800_000_000;

function makeKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
  return { privateKey, jwk, jkt: dpopJwkThumbprint(jwk) };
}
type Key = ReturnType<typeof makeKey>;

function proof(key: Key, overrides: { header?: object; payload?: object; signWith?: KeyObject } = {}) {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.jwk, ...overrides.header };
  const payload = { htm: "POST", htu: URL_, jti: "jti-1", iat: NOW, ath: dpopAccessTokenHash(TOKEN), ...overrides.payload };
  const signingInput = `${b64(header)}.${b64(payload)}`;
  const signature = sign("sha256", Buffer.from(signingInput), { key: overrides.signWith ?? key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}
const verifyArgs = (p: string | undefined, key: Key | null, extra: object = {}) => ({
  proof: p, method: "POST", url: URL_, nowSeconds: NOW, expectedJkt: key?.jkt ?? null, accessToken: TOKEN, ...extra,
});

describe("verifyDpopProof", () => {
  const key = makeKey();

  it("accepts a valid proof and returns its thumbprint", () => {
    const result = verifyDpopProof(verifyArgs(proof(key), key));
    expect(result).toEqual({ ok: true, jkt: key.jkt, jti: "jti-1", iat: NOW });
    expect(isValidDpopJkt(key.jkt)).toBe(true);
  });

  it("rejects missing and malformed proofs", () => {
    expect(verifyDpopProof(verifyArgs(undefined, key))).toEqual({ ok: false, failure: "missing_proof" });
    expect(verifyDpopProof(verifyArgs("a.b", key))).toEqual({ ok: false, failure: "malformed_proof" });
    expect(verifyDpopProof(verifyArgs(proof(key, { header: { typ: "JWT" } }), key))).toEqual({ ok: false, failure: "malformed_proof" });
    expect(verifyDpopProof(verifyArgs(proof(key, { header: { alg: "RS256" } }), key))).toEqual({ ok: false, failure: "malformed_proof" });
  });

  it("rejects a JWK that carries the private d parameter", () => {
    const leaked = { ...key.jwk, d: "AAAA" };
    expect(verifyDpopProof(verifyArgs(proof(key, { header: { jwk: leaked } }), null))).toEqual({ ok: false, failure: "malformed_proof" });
  });

  it("rejects thumbprint, method, url and token mismatches", () => {
    const other = makeKey();
    expect(verifyDpopProof(verifyArgs(proof(other), key))).toEqual({ ok: false, failure: "key_mismatch" });
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { htm: "GET" } }), key))).toEqual({ ok: false, failure: "request_mismatch" });
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { htu: `${URL_}/x` } }), key))).toEqual({ ok: false, failure: "request_mismatch" });
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { ath: dpopAccessTokenHash("other") } }), key))).toEqual({ ok: false, failure: "token_mismatch" });
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { ath: undefined } }), key))).toEqual({ ok: false, failure: "token_mismatch" });
  });

  it("rejects a proof signed by a different private key", () => {
    const other = makeKey();
    const forged = proof(key, { signWith: other.privateKey });
    expect(verifyDpopProof(verifyArgs(forged, key))).toEqual({ ok: false, failure: "invalid_signature" });
  });

  it("enforces the clock-skew window in both directions", () => {
    const edge = DPOP_MAX_CLOCK_SKEW_SECONDS;
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { iat: NOW - edge } }), key)).ok).toBe(true);
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { iat: NOW + edge } }), key)).ok).toBe(true);
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { iat: NOW - edge - 1 } }), key))).toEqual({ ok: false, failure: "time_window" });
    expect(verifyDpopProof(verifyArgs(proof(key, { payload: { iat: NOW + edge + 1 } }), key))).toEqual({ ok: false, failure: "time_window" });
  });

  it("normalizes ws/wss upgrade URLs and strips query/hash", () => {
    expect(normalizeDpopHtu("wss://h.example/api/endpoints/d/ws?x=1#f")).toBe("https://h.example/api/endpoints/d/ws");
    expect(normalizeDpopHtu("ws://h.example/p?x=1")).toBe("http://h.example/p");
    expect(normalizeDpopHtu("not a url")).toBeNull();
    const wsProof = proof(key, { payload: { htm: "GET", htu: "https://h.example/api/endpoints/d/ws" } });
    const result = verifyDpopProof({ ...verifyArgs(wsProof, key), method: "GET", url: "wss://h.example/api/endpoints/d/ws?v=1" });
    expect(result.ok).toBe(true);
  });

  it("validates jkt format", () => {
    expect(isValidDpopJkt("short")).toBe(false);
    expect(isValidDpopJkt(`${"A".repeat(42)}=`)).toBe(false);
    expect(isValidDpopJkt("A".repeat(43))).toBe(true);
  });
});

describe("DpopReplayCache", () => {
  it("rejects a repeated jti inside the TTL and accepts it after expiry", () => {
    const cache = new DpopReplayCache(1_000, 10);
    expect(cache.checkAndRecord("k", "j", 0)).toBe(true);
    expect(cache.checkAndRecord("k", "j", 999)).toBe(false);
    expect(cache.checkAndRecord("k", "j", 1_001)).toBe(true);
    expect(cache.checkAndRecord("other", "j", 1_002)).toBe(true);
  });

  it("evicts the oldest entry once the cap is reached", () => {
    const cache = new DpopReplayCache(60_000, 2);
    cache.checkAndRecord("k", "a", 0);
    cache.checkAndRecord("k", "b", 1);
    cache.checkAndRecord("k", "c", 2);
    expect(cache.size).toBe(2);
    expect(cache.checkAndRecord("k", "a", 3)).toBe(true); // evicted, so fresh again
    expect(cache.checkAndRecord("k", "c", 4)).toBe(false);
  });

  it("does not share state across instances and defaults the TTL above twice the skew window", () => {
    const first = new DpopReplayCache(), second = new DpopReplayCache();
    expect(first.checkAndRecord("k", "j", 0)).toBe(true);
    expect(second.checkAndRecord("k", "j", 0)).toBe(true);
    expect(first.checkAndRecord("k", "j", 2 * DPOP_MAX_CLOCK_SKEW_SECONDS * 1000)).toBe(false);
  });
});
