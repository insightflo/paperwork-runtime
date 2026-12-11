// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/param-headers.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

export const HEADER_MISMATCH = -32020;
const PARAM_HEADER_PREFIX = "Mcp-Param-";
const SENTINEL_PREFIX = "=?base64?";
const SENTINEL_SUFFIX = "?=";
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const CANONICAL_DECIMAL = /^-?\d+(\.\d+)?$/u;
const HEADER_TYPES = new Set(["string", "integer", "number", "boolean"]);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade"]);
export const REDACTED = "[redacted]";

export interface HeaderDeclaration { path: string[]; header: string; type: string }
export interface ParamHeaderMismatch {
  cell: "param-header-missing" | "param-header-invalid-encoding" | "param-header-mismatch";
  header: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function headerDeclarations(schema: unknown): HeaderDeclaration[] {
  const found: HeaderDeclaration[] = [];
  const visit = (node: unknown, path: string[]): void => {
    if (!isRecord(node)) return;
    const header = node["x-mcp-header"];
    const type = node.type;
    if (path.length > 0 && typeof header === "string" && header !== "" &&
        typeof type === "string" && HEADER_TYPES.has(type)) {
      found.push({ path, header, type });
    }
    if (isRecord(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) visit(child, [...path, key]);
    }
  };
  visit(schema, []);
  return found;
}

export function decodeParamHeader(value: string): string | undefined {
  if (value.length < SENTINEL_PREFIX.length + SENTINEL_SUFFIX.length ||
      !value.startsWith(SENTINEL_PREFIX) || !value.endsWith(SENTINEL_SUFFIX)) return value;
  const encoded = value.slice(SENTINEL_PREFIX.length, value.length - SENTINEL_SUFFIX.length);
  if (!CANONICAL_BASE64.test(encoded)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
  } catch {
    return undefined;
  }
}

function headerText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return undefined;
  return String(value);
}

function valueAt(root: unknown, path: string[]): unknown {
  let node = root;
  for (const key of path) {
    if (!isRecord(node)) return undefined;
    node = node[key];
  }
  return node;
}

export function paramHeaderMismatch(
  schema: unknown,
  args: Record<string, unknown> | undefined,
  headers: Headers,
): ParamHeaderMismatch | null {
  for (const declaration of headerDeclarations(schema)) {
    const header = PARAM_HEADER_PREFIX + declaration.header;
    const raw = valueAt(args, declaration.path);
    if (raw === undefined || raw === null) continue;
    const expected = headerText(raw);
    if (expected === undefined) continue;
    const name = declaration.path.join(".");
    const sent = headers.get(header);
    if (sent === null) {
      return { cell: "param-header-missing", header, body: `the body carries ${name} but the ${header} header is absent` };
    }
    const decoded = decodeParamHeader(sent);
    if (decoded === undefined) {
      return { cell: "param-header-invalid-encoding", header, body: `the ${header} header carries an invalid Base64 sentinel value` };
    }
    const numeric = (declaration.type === "integer" || declaration.type === "number") &&
      typeof raw === "number" && CANONICAL_DECIMAL.test(decoded);
    if (numeric ? Number(decoded) !== raw : decoded !== expected) {
      return { cell: "param-header-mismatch", header, body: `the ${header} header disagrees with the body value of ${name}` };
    }
  }
  return null;
}

export type ResolveSecretRef = (secretId: string) => Promise<string>;

/** Resolves `{ headerName: secretId }` into real header values at call time; values are never persisted. */
export async function resolveHeaderRefs(
  refs: Readonly<Record<string, string>>,
  resolveSecretRef: ResolveSecretRef,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, secretId] of Object.entries(refs)) {
    if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      throw new Error(`mcp_gateway_header_not_allowed:${name}`);
    }
    const value = await resolveSecretRef(secretId);
    if (/[\r\n\0]/u.test(value)) throw new Error(`mcp_gateway_header_value_invalid:${name}`);
    out[name] = value;
  }
  return out;
}

export async function resolveEnvRefs(
  refs: Readonly<Record<string, string>>,
  resolveSecretRef: ResolveSecretRef,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, secretId] of Object.entries(refs)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error(`mcp_gateway_env_name_invalid:${name}`);
    out[name] = await resolveSecretRef(secretId);
  }
  return out;
}

/** Strict redaction for logs/diagnostics: every header value is masked, names are kept. */
export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.keys(headers).map((name) => [name, REDACTED]));
}

/** Removes every occurrence of each resolved secret value from free text. */
export function redactSecretValues(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(REDACTED);
  }
  return out;
}
