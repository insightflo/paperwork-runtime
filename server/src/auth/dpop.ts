// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";

export const DPOP_MAX_CLOCK_SKEW_SECONDS = 300;
/** Must exceed 2 * DPOP_MAX_CLOCK_SKEW_SECONDS so a proof cannot outlive its replay entry while still valid. */
export const DPOP_REPLAY_TTL_MS = 660_000;
export const DPOP_REPLAY_MAX_ENTRIES = 10_000;
const DPOP_JKT_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const dpopPublicJwkSchema = z
  .object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string().min(1), y: z.string().min(1) })
  .passthrough()
  .refine((jwk) => !("d" in jwk), "a DPoP header must not carry a private key");

const dpopHeaderSchema = z.object({
  typ: z.literal("dpop+jwt"),
  alg: z.literal("ES256"),
  jwk: dpopPublicJwkSchema,
});

const dpopPayloadSchema = z.object({
  htm: z.string().min(1),
  htu: z.string().min(1),
  jti: z.string().min(1).max(200),
  iat: z.number().int(),
  ath: z.string().optional(),
});

export type DpopFailure =
  | "missing_proof"
  | "malformed_proof"
  | "key_mismatch"
  | "request_mismatch"
  | "token_mismatch"
  | "time_window"
  | "invalid_signature"
  | "replay";

export type DpopVerification =
  | { ok: true; jkt: string; jti: string; iat: number }
  | { ok: false; failure: DpopFailure };

export interface VerifyDpopProofArgs {
  proof: string | undefined;
  method: string;
  url: string;
  nowSeconds: number;
  /** Optional lower bound for `iat`; omitted means only the clock-skew window applies. */
  notBeforeSeconds?: number;
  expectedJkt: string | null;
  accessToken: string | null;
}

function base64UrlSha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function dpopAccessTokenHash(accessToken: string): string {
  return base64UrlSha256(accessToken);
}

export function dpopJwkThumbprint(jwk: { crv: string; kty: string; x: string; y: string }): string {
  return base64UrlSha256(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }));
}

export function isValidDpopJkt(value: string): boolean {
  return typeof value === "string" && DPOP_JKT_PATTERN.test(value);
}

export function normalizeDpopHtu(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString();
}

function decodeJson(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

export function verifyDpopProof(args: VerifyDpopProofArgs): DpopVerification {
  if (args.proof === undefined || args.proof.trim().length === 0) return { ok: false, failure: "missing_proof" };
  const parts = args.proof.trim().split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return { ok: false, failure: "malformed_proof" };
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  let header: z.infer<typeof dpopHeaderSchema>;
  let payload: z.infer<typeof dpopPayloadSchema>;
  try {
    const parsedHeader = dpopHeaderSchema.safeParse(decodeJson(encodedHeader));
    const parsedPayload = dpopPayloadSchema.safeParse(decodeJson(encodedPayload));
    if (!parsedHeader.success || !parsedPayload.success) return { ok: false, failure: "malformed_proof" };
    header = parsedHeader.data;
    payload = parsedPayload.data;
  } catch {
    return { ok: false, failure: "malformed_proof" };
  }
  const jkt = dpopJwkThumbprint(header.jwk);
  if (args.expectedJkt !== null && jkt !== args.expectedJkt) return { ok: false, failure: "key_mismatch" };
  const htu = normalizeDpopHtu(args.url);
  if (payload.htm.toUpperCase() !== args.method.toUpperCase() || htu === null || payload.htu !== htu) {
    return { ok: false, failure: "request_mismatch" };
  }
  if (args.accessToken !== null && payload.ath !== dpopAccessTokenHash(args.accessToken)) {
    return { ok: false, failure: "token_mismatch" };
  }
  let signatureValid = false;
  try {
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: header.jwk.x, y: header.jwk.y },
      format: "jwk",
    });
    signatureValid = verify(
      "sha256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`, "utf8"),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(encodedSignature, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, failure: "invalid_signature" };
  if (
    Math.abs(args.nowSeconds - payload.iat) > DPOP_MAX_CLOCK_SKEW_SECONDS ||
    (args.notBeforeSeconds !== undefined && payload.iat < args.notBeforeSeconds)
  ) {
    return { ok: false, failure: "time_window" };
  }
  return { ok: true, jkt, jti: payload.jti, iat: payload.iat };
}

/**
 * Bounded in-memory `jti` replay guard. Single-instance scope only: a multi-instance
 * deployment needs a shared store, otherwise a proof may be replayed once per instance.
 */
export class DpopReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs: number = DPOP_REPLAY_TTL_MS,
    private readonly maxEntries: number = DPOP_REPLAY_MAX_ENTRIES,
  ) {}

  /** Records the proof and returns true when fresh; returns false when it was already seen inside the TTL. */
  checkAndRecord(jkt: string, jti: string, nowMs: number): boolean {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt > nowMs) break; // insertion order == expiry order for a fixed TTL
      this.seen.delete(key);
    }
    const key = `${jkt}\u0000${jti}`;
    if (this.seen.has(key)) return false;
    while (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next();
      if (oldest.done) break;
      this.seen.delete(oldest.value);
    }
    this.seen.set(key, nowMs + this.ttlMs);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}
