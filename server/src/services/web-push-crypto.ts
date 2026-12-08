import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export type PushDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

const MAX_ENDPOINT_LEN = 2048;
const MAX_PLAINTEXT_BYTES = 3993;
const AES128GCM_RS = 4096;

const BLOCKED_V4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) BLOCKED_V4.addSubnet(address, prefix, "ipv4");

const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

const BLOCKED_V6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) BLOCKED_V6.addSubnet(address, prefix, "ipv6");

function decodeBase64Flexible(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const buf = Buffer.from(normalized + pad, "base64");
  return buf.length > 0 ? buf : null;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const trimmed = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  // Reject IPv6 zone identifiers (link-local scoped addresses) and malformed literals.
  if (!trimmed || trimmed.includes("%")) return true;
  const family = isIP(trimmed);
  if (family === 4) return BLOCKED_V4.check(trimmed, "ipv4");
  if (family !== 6) return true;
  // BlockList parses IPv6 to 128-bit binary, blocking non-canonical forms (0:0:...:1, ::0:ffff:7f00:1, NAT64, ULA, doc).
  return !GLOBAL_V6.check(trimmed, "ipv6") || BLOCKED_V6.check(trimmed, "ipv6");
}

export function isSafeWebPushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LEN) return false;
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) return false;
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  const family = isIP(host);
  if (family !== 0) return !isPrivateOrReservedIp(host);
  return host.includes(".");
}

export async function assertSafeWebPushDispatchHost(
  endpoint: string,
  lookupFn?: PushDnsLookup,
): Promise<{ url: URL; pinnedIp: string; pinnedIps: string[]; family: 4 | 6 }> {
  if (!isSafeWebPushEndpoint(endpoint)) throw new Error("unsafe_web_push_endpoint");
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url, pinnedIp: host, pinnedIps: [host], family: literalFamily };
  }
  const resolve = lookupFn ?? ((h: string) => dnsLookup(h, { all: true, verbatim: true }));
  const records = await resolve(host);
  if (!records || records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error("unsafe_web_push_resolved_ip");
  }
  const pinnedIps = Array.from(new Set(records.map((r) => r.address.trim().toLowerCase().replace(/^\[|\]$/g, ""))));
  if (pinnedIps.length === 0 || pinnedIps.some((ip) => isIP(ip) !== 4 && isIP(ip) !== 6)) {
    throw new Error("unsafe_web_push_resolved_ip");
  }
  const pinnedIp = pinnedIps[0]!;
  const pinnedFamily = isIP(pinnedIp) as 4 | 6;
  return { url, pinnedIp, pinnedIps, family: pinnedFamily };
}

/** Sends HTTPS POST directly to verified pinned IP(s) with normalized TLS SNI and no redirects (closes DNS-rebinding TOCTOU). */
export async function postPinnedWebPush(input: {
  url: URL;
  pinnedIp: string;
  pinnedIps?: string[];
  headers: Record<string, string>;
  body: Buffer;
  timeoutMs: number;
}): Promise<{ status: number }> {
  const host = input.url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const targets = Array.from(new Set([...(input.pinnedIps ?? []), input.pinnedIp].filter(Boolean)));
  const deadline = Date.now() + Math.max(1, input.timeoutMs);
  const postOne = (ip: string, remainingMs: number) =>
    new Promise<{ status: number }>((resolve, reject) => {
      let settled = false;
      const onResolve = (status: number) => {
        if (settled) return;
        settled = true;
        resolve({ status });
      };
      const onReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = httpsRequest({
        hostname: ip,
        port: input.url.port ? Number(input.url.port) : 443,
        path: `${input.url.pathname}${input.url.search}`,
        method: "POST",
        agent: false,
        servername: host && !isIP(host) ? host : undefined,
        headers: {
          ...input.headers,
          Host: input.url.host,
          "Content-Length": String(input.body.length),
        },
        signal: AbortSignal.timeout(remainingMs),
      }, (res) => {
        res.on("error", () => {});
        const status = res.statusCode ?? 0;
        res.resume();
        res.destroy();
        onResolve(status);
      });
      req.on("error", onReject);
      req.end(input.body);
    });

  let lastErr: unknown;
  for (const ip of targets) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw lastErr ?? new Error("web_push_dispatch_timeout");
    try {
      return await postOne(ip, remainingMs);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("web_push_dispatch_failed");
}

function padPrivateKey32(raw: Buffer): Buffer {
  if (raw.length === 0 || raw.length > 32) throw new Error("invalid_vapid_private_key");
  return raw.length === 32 ? raw : Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
}

export function deriveVapidPublicKey(privateKeyBase64Url: string): string {
  const priv = decodeBase64Flexible(privateKeyBase64Url);
  if (!priv || priv.length === 0 || priv.length > 32) throw new Error("invalid_vapid_private_key");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(padPrivateKey32(priv));
  return ecdh.getPublicKey().toString("base64url");
}

export function generateVapidKeyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: padPrivateKey32(ecdh.getPrivateKey()).toString("base64url"),
  };
}

export function validateWebPushKeys(p256dh: string, auth: string): { uaPub: Buffer; authBuf: Buffer } {
  const uaPub = decodeBase64Flexible(p256dh);
  const authBuf = decodeBase64Flexible(auth);
  if (!uaPub || uaPub.length !== 65 || uaPub[0] !== 0x04) throw new Error("invalid_p256dh_key");
  if (!authBuf || authBuf.length !== 16) throw new Error("invalid_auth_secret");
  const check = createECDH("prime256v1");
  check.generateKeys();
  try { check.computeSecret(uaPub); } catch { throw new Error("invalid_p256dh_point"); }
  return { uaPub, authBuf };
}

export function buildVapidAuthHeader(input: {
  endpoint: string;
  subject: string;
  publicKey: string;
  privateKey: string;
  nowSec?: number;
  ttlSec?: number;
}): string {
  if (!isSafeWebPushEndpoint(input.endpoint)) throw new Error("unsafe_web_push_endpoint");
  if (!/^(mailto:|https:\/\/)/i.test(input.subject.trim())) throw new Error("invalid_vapid_subject");
  const pub = decodeBase64Flexible(input.publicKey);
  const rawPriv = decodeBase64Flexible(input.privateKey);
  if (!pub || pub.length !== 65 || pub[0] !== 0x04 || !rawPriv || rawPriv.length === 0 || rawPriv.length > 32) {
    throw new Error("invalid_vapid_keypair");
  }
  const priv = padPrivateKey32(rawPriv);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = Math.min(Math.max(input.ttlSec ?? 12 * 3600, 60), 24 * 3600);
  const headerB64 = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify({
    aud: new URL(input.endpoint).origin,
    exp: nowSec + ttlSec,
    sub: input.subject.trim(),
  })).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const privateKeyObj = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33, 65).toString("base64url"),
      d: priv.toString("base64url"),
    },
    format: "jwk",
  });
  const sig = cryptoSign("sha256", Buffer.from(signingInput), { key: privateKeyObj, dsaEncoding: "ieee-p1363" });
  return `vapid t=${signingInput}.${sig.toString("base64url")}, k=${pub.toString("base64url")}`;
}

export function encryptWebPushPayload(input: {
  payload: string | Buffer;
  userPublicKey: string;
  userAuth: string;
}): { body: Buffer; contentEncoding: "aes128gcm" } {
  const plaintext = typeof input.payload === "string" ? Buffer.from(input.payload, "utf8") : input.payload;
  if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error("web_push_payload_too_large");
  const { uaPub, authBuf } = validateWebPushKeys(input.userPublicKey, input.userAuth);
  const serverEcdh = createECDH("prime256v1");
  serverEcdh.generateKeys();
  const asPub = serverEcdh.getPublicKey();
  const ecdhSecret = serverEcdh.computeSecret(uaPub);
  const salt = randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authBuf, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = Buffer.alloc(16 + 4 + 1 + asPub.length);
  salt.copy(header, 0);
  header.writeUInt32BE(AES128GCM_RS, 16);
  header.writeUInt8(asPub.length, 20);
  asPub.copy(header, 21);
  return { body: Buffer.concat([header, encrypted, tag]), contentEncoding: "aes128gcm" };
}
