import { generateKeyPairSync, sign } from "node:crypto";
import { dpopAccessTokenHash, dpopJwkThumbprint } from "../../auth/dpop.js";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
let counter = 0;

export type DpopTestKey = ReturnType<typeof makeDpopKey>;

export function makeDpopKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };
  return { privateKey, jwk, jkt: dpopJwkThumbprint(jwk) };
}

/** Signs an RFC 9449 proof. `htu` is passed verbatim (callers use the http(s) form of ws(s) URLs). */
export function signDpopProof(key: DpopTestKey, args: { method: string; htu: string; token?: string; jti?: string; iat?: number }) {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: key.jwk };
  const payload = { htm: args.method, htu: args.htu, jti: args.jti ?? `jti-${++counter}-${Date.now()}`,
    iat: args.iat ?? Math.floor(Date.now() / 1000), ...(args.token ? { ath: dpopAccessTokenHash(args.token) } : {}) };
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
