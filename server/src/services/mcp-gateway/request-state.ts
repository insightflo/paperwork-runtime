// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/request-state.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { z } from "zod";

const stateSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("relay") }),
  z.strictObject({ kind: z.literal("park"), id: z.string().min(1) }),
  z.strictObject({ kind: z.literal("resend") }),
]);
export type GatewayState = z.infer<typeof stateSchema>;

const envelopeSchema = z.strictObject({
  v: z.literal(1),
  caller: z.string(),
  digest: z.string(),
  expires: z.number(),
  state: stateSchema,
});
type Envelope = z.infer<typeof envelopeSchema>;

const PURPOSE = "paperwork.mcp-gateway.request-state.v1";
const TOKEN_PREFIX = "pwrs1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** Canonical-JSON (sorted keys, no undefined) SHA-256 of `method` + `params`, base64url. */
export function requestDigest(method: string, params: unknown): string {
  return createHash("sha256")
    .update(method)
    .update("\n")
    .update(canonicalJson(params))
    .digest("base64url");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export interface SealInput {
  caller: string;
  digest: string;
  ttlMs: number;
  state: GatewayState;
}

export interface OpenInput {
  sealed: string;
  caller: string;
  digest: string;
}

/**
 * AEAD-sealed request state: the token binds caller id + request digest + TTL.
 * `open` returns null (fail closed) on tamper, expiry, purpose/caller/digest mismatch.
 */
export interface RequestStateCodec {
  seal(input: SealInput): string;
  open(input: OpenInput): GatewayState | null;
}

export interface RequestStateCodecOptions {
  /** Exactly 32 bytes (AES-256). Anything else is a misconfiguration and throws. */
  secretKey: Buffer;
  now?: () => number;
}

export function createRequestStateCodec(options: RequestStateCodecOptions): RequestStateCodec {
  const key = options.secretKey;
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`mcp_gateway_state_key_invalid:${key?.length ?? "none"}`);
  }
  const now = options.now ?? Date.now;

  return {
    seal({ caller, digest, ttlMs, state }) {
      const envelope: Envelope = { v: 1, caller, digest, expires: now() + ttlMs, state };
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(PURPOSE, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [TOKEN_PREFIX, iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(".");
    },

    open({ sealed, caller, digest }) {
      if (typeof sealed !== "string" || sealed.length > 4096) return null;
      const parts = sealed.split(".");
      if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return null;
      const iv = decode(parts[1]!, IV_BYTES);
      const ciphertext = decode(parts[2]!, undefined);
      const tag = decode(parts[3]!, TAG_BYTES);
      if (!iv || !ciphertext || !tag) return null;
      let plaintext: string;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from(PURPOSE, "utf8"));
        decipher.setAuthTag(tag);
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      } catch {
        return null;
      }
      let json: unknown;
      try {
        json = JSON.parse(plaintext);
      } catch {
        return null;
      }
      const envelope = envelopeSchema.safeParse(json);
      if (
        !envelope.success ||
        envelope.data.caller !== caller ||
        envelope.data.digest !== digest ||
        !(envelope.data.expires > now())
      ) {
        return null;
      }
      return envelope.data.state;
    },
  };
}

function decode(part: string, expectedLength: number | undefined): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(part)) return null;
  const buffer = Buffer.from(part, "base64url");
  if (expectedLength !== undefined && buffer.length !== expectedLength) return null;
  return buffer.length === 0 ? null : buffer;
}

/** Decodes a configured key (64-char hex, base64 32 bytes, or raw 32 chars); null when unusable. */
export function decodeRequestStateKey(raw: string | undefined): Buffer | null {
  const trimmed = (raw ?? "").trim();
  if (/^[A-Fa-f0-9]{64}$/u.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (/^[A-Za-z0-9+/=_-]+$/u.test(trimmed) && Buffer.from(trimmed, "base64").length === KEY_BYTES) {
    return Buffer.from(trimmed, "base64");
  }
  return Buffer.byteLength(trimmed, "utf8") === KEY_BYTES ? Buffer.from(trimmed, "utf8") : null;
}
