// Portions adapted from get-bb/bb (apps/server/src/services/access/dpop.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { DpopReplayCache, isValidDpopJkt, verifyDpopProof, type DpopFailure } from "../auth/dpop.js";

/** Single-instance replay guard shared by endpoint HTTP routes and WS upgrades. */
export const endpointDpopReplayCache = new DpopReplayCache();

export type EndpointDpopResult =
  | { ok: true; mode: "bound" | "legacy_bearer" | "legacy_proof_unbound" }
  | { ok: false; status: 401; code: string };

export interface VerifyEndpointDpopArgs {
  method: string;
  /** Full request URL (http/https/ws/wss); query and fragment are ignored by `htu` matching. */
  url: string;
  accessToken: string;
  dpopHeader: string | string[] | undefined;
  storedDpopJkt: string | null;
  nowMs?: number;
  replayCache?: DpopReplayCache;
}

const legacyBearerCounter = { count: 0 };
/** Telemetry: number of bearer-only requests accepted from devices that have no bound DPoP key. */
export const endpointDpopTelemetry = () => ({ legacyBearerAccepted: legacyBearerCounter.count });

export function isEndpointDpopRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PAPERWORK_ENDPOINT_REQUIRE_DPOP?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function headerValue(header: string | string[] | undefined): string | undefined {
  if (Array.isArray(header)) return header.length === 1 ? header[0] : "multiple";
  return header === undefined || header.trim() === "" ? undefined : header;
}

const fail = (failure: DpopFailure | string): { ok: false; status: 401; code: string } =>
  ({ ok: false, status: 401, code: `dpop_${failure}` });

function checkProof(args: VerifyEndpointDpopArgs, proof: string, expectedJkt: string | null, accessToken: string | null) {
  const nowMs = args.nowMs ?? Date.now();
  const result = verifyDpopProof({ proof, method: args.method, url: args.url, nowSeconds: Math.floor(nowMs / 1000),
    expectedJkt, accessToken });
  if (!result.ok) return fail(result.failure);
  if (!(args.replayCache ?? endpointDpopReplayCache).checkAndRecord(result.jkt, result.jti, nowMs)) return fail("replay");
  return { ok: true as const, jkt: result.jkt };
}

/** Gate 1 Rev 2 3-way matrix: bound key (mandatory proof) / legacy+required (re-pair) / legacy+optional (never auto-bind). */
export function verifyEndpointDpopRequest(args: VerifyEndpointDpopArgs): EndpointDpopResult {
  const proof = headerValue(args.dpopHeader);
  if (args.storedDpopJkt !== null) {
    if (proof === undefined) return fail("missing_proof");
    const checked = checkProof(args, proof, args.storedDpopJkt, args.accessToken);
    return checked.ok ? { ok: true, mode: "bound" } : checked;
  }
  if (isEndpointDpopRequired()) return { ok: false, status: 401, code: "dpop_required_re_pair" };
  if (proof === undefined) {
    legacyBearerCounter.count += 1;
    return { ok: true, mode: "legacy_bearer" };
  }
  // A proof presented by an unbound device must still be valid, but it never binds a key (no TOFU).
  const checked = checkProof(args, proof, null, args.accessToken);
  return checked.ok ? { ok: true, mode: "legacy_proof_unbound" } : checked;
}

export type PairingDpopEnrollment =
  | { ok: true; dpopJkt: string | null }
  | { ok: false; status: 400 | 401; code: string };

/** Validates optional pair-complete DPoP enrollment input and returns the normalized `dpopJkt` (or null). */
export function validatePairingDpopEnrollment(args: {
  dpopJkt: string | null | undefined; dpopHeader: string | string[] | undefined;
  method: string; url: string; accessToken?: string | null; nowMs?: number; replayCache?: DpopReplayCache;
}): PairingDpopEnrollment {
  const dpopJkt = args.dpopJkt ?? null;
  if (dpopJkt !== null && !isValidDpopJkt(dpopJkt)) return { ok: false, status: 400, code: "invalid_dpop_jkt" };
  const proof = headerValue(args.dpopHeader);
  if (proof === undefined) return { ok: true, dpopJkt };
  if (dpopJkt === null) return { ok: false, status: 400, code: "dpop_jkt_required" };
  const checked = checkProof({ method: args.method, url: args.url, accessToken: args.accessToken ?? "", dpopHeader: proof,
    storedDpopJkt: null, nowMs: args.nowMs, replayCache: args.replayCache }, proof, dpopJkt, args.accessToken ?? null);
  return checked.ok ? { ok: true, dpopJkt } : checked;
}

/** Builds the externally visible request URL (honours Express `trust proxy` through `req.protocol`). */
export function dpopRequestUrl(req: { protocol: string; originalUrl: string; get(name: string): string | undefined }): string {
  return `${req.protocol}://${req.get("host") ?? ""}${req.originalUrl}`;
}
