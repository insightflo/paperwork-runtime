import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type PushDnsLookup = (hostname: string) => Promise<Array<{ address: string }>>;

const MAX_ENDPOINT_LEN = 2048;
const MAX_PLAINTEXT_BYTES = 3993;
const AES128GCM_RS = 4096;

function decodeBase64Flexible(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const buf = Buffer.from(normalized + pad, "base64");
  return buf.length > 0 ? buf : null;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family !== 6) return true;
  if (ip === "::" || ip === "::1" || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff")) return true;
  if (/^fe[89ab]/.test(ip)) return true;
  const mappedV4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mappedV4) return isPrivateIpv4(mappedV4[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16), lo = parseInt(mappedHex[2]!, 16);
    return isPrivateIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  return false;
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

export async function assertSafeWebPushDispatchHost(endpoint: string, lookupFn?: PushDnsLookup): Promise<URL> {
  if (!isSafeWebPushEndpoint(endpoint)) throw new Error("unsafe_web_push_endpoint");
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host) === 0) {
    const resolve = lookupFn ?? ((h: string) => dnsLookup(h, { all: true, verbatim: true }));
    const records = await resolve(host);
    if (!records || records.length === 0 || records.some((r) => isPrivateOrReservedIp(r.address))) {
      throw new Error("unsafe_web_push_resolved_ip");
    }
  }
  return url;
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
