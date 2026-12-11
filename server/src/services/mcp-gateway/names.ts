// Portions adapted from get-bb/bb (plugins/mcp-gateway/src/engine/names.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { createHash } from "node:crypto";

export const NAME_SEPARATOR = "__";
export const EXPOSED_NAME_MAX_LENGTH = 64;
export const SLUG_MAX_LENGTH = 32;

const SAFE_NAME = /^[A-Za-z0-9_-]+$/u;
const SLUG_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u;
const ID_SEPARATOR = ".";

/** A valid slug starts with a letter and never contains the `__` separator, so the first `__` splits uniquely. */
export function isValidSlug(slug: string): boolean {
  return slug.length <= SLUG_MAX_LENGTH && SLUG_PATTERN.test(slug);
}

/** Deterministic slug normalization (lowercase, `[a-z0-9_]`, no leading digit, no `__`). */
export function normalizeSlug(input: string): string {
  let slug = input.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "");
  if (!/^[a-z]/u.test(slug)) slug = `c_${slug}`.replace(/_+$/u, "");
  slug = slug.slice(0, SLUG_MAX_LENGTH).replace(/_+$/u, "");
  return slug.length > 0 && slug !== "c" ? slug : "mcp";
}

/** Returns a slug not present in `taken`, appending `_2`, `_3`, ... deterministically. */
export function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  const slug = normalizeSlug(base);
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${slug.slice(0, SLUG_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function hashOf(name: string, length: number): string {
  return createHash("sha256").update(name).digest("hex").slice(0, length);
}

export function exposedName(slug: string, name: string, hashLength = 6): string {
  const plain = `${slug}${NAME_SEPARATOR}${name}`;
  if (plain.length <= EXPOSED_NAME_MAX_LENGTH && SAFE_NAME.test(name)) return plain;
  const hash = hashOf(name, hashLength);
  const cleaned = name.replace(/[^A-Za-z0-9_-]+/gu, "_");
  const room = EXPOSED_NAME_MAX_LENGTH - slug.length - NAME_SEPARATOR.length - hash.length - 1;
  return `${slug}${NAME_SEPARATOR}${cleaned.slice(0, Math.max(room, 1))}_${hash}`;
}

export function slugOfExposedName(name: string): string | null {
  const at = name.indexOf(NAME_SEPARATOR);
  return at <= 0 ? null : name.slice(0, at);
}

export function exposedId(slug: string, id: string): string {
  return `${slug}${ID_SEPARATOR}${id}`;
}

export function parseExposedId(exposed: string): { slug: string; id: string } | null {
  const at = exposed.indexOf(ID_SEPARATOR);
  return at <= 0 ? null : { slug: exposed.slice(0, at), id: exposed.slice(at + 1) };
}

export interface ConnectionNames {
  readonly slug: string;
  name(upstream: string): string;
  id(upstream: string): string;
  /** Reverse lookup for names produced by `name()` via a registry built with `register`. */
  register(upstreamNames: readonly string[]): void;
  resolve(exposed: string): string | undefined;
}

/**
 * Per-connection names. `register` assigns each upstream tool a collision-free exposed
 * name (the hash is lengthened until unique) and keeps the reverse map.
 */
export function namesOf(slug: string): ConnectionNames {
  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();
  return {
    slug,
    name: (upstream) => forward.get(upstream) ?? exposedName(slug, upstream),
    id: (upstream) => exposedId(slug, upstream),
    register(upstreamNames) {
      for (const upstream of upstreamNames) {
        if (forward.has(upstream)) continue;
        let exposed = exposedName(slug, upstream);
        for (let len = 8; reverse.has(exposed) && len <= 64; len += 4) {
          exposed = exposedName(slug, upstream, len);
        }
        if (reverse.has(exposed)) throw new Error(`mcp_gateway_name_collision:${upstream}`);
        forward.set(upstream, exposed);
        reverse.set(exposed, upstream);
      }
    },
    resolve: (exposed) => reverse.get(exposed),
  };
}
