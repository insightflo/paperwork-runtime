// Portions adapted from get-bb/bb (plugins/inline-vis/assets.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import fs from "node:fs";
import path from "node:path";

export const MAX_TOTAL_INLINED_BYTES = 16 * 1024 * 1024;
export const MAX_SINGLE_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_INLINED_ASSETS = 64;
export const MAX_INLINE_DEPTH = 4;

export type InlineAssetErrorCode =
  | "path_escape"
  | "invalid_reference"
  | "not_a_file"
  | "asset_too_large"
  | "total_too_large"
  | "too_many_assets"
  | "depth_exceeded";

export class InlineAssetError extends Error {
  constructor(
    readonly code: InlineAssetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InlineAssetError";
  }
}

export interface InlineAssetLimits {
  maxTotalBytes: number;
  maxSingleBytes: number;
  maxAssets: number;
  maxDepth: number;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "noscript", "iframe"]);
const MARKUP = /<!--[\s\S]*?(?:-->|$)|<([a-zA-Z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const CSS_REFERENCE =
  /\/\*[\s\S]*?(?:\*\/|$)|@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)|"([^"]*)"|'([^']*)')([^;{}\n]*);?|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi;

function attr(body: string, name: string) {
  const match = new RegExp(`(?:^|\\s)(${name})\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(body);
  if (!match) return null;
  const start = match.index + match[0].indexOf(match[1]);
  return { value: match[2] ?? match[3] ?? match[4] ?? "", start, end: match.index + match[0].length };
}

function withoutAttr(body: string, found: { start: number; end: number }): string {
  return body.slice(0, found.start).replace(/\s+$/, "") + body.slice(found.end);
}

const inRoot = (root: string, target: string) => target === root || target.startsWith(root + path.sep);

/**
 * Resolves a document-relative reference to a real file path that is guaranteed to live
 * inside `rootDir`. Returns null for references that are not local (URLs, anchors,
 * root-absolute paths) or that do not exist. Throws `path_escape` when the reference
 * leaves the root lexically (`../`) or through a symlink (checked on the realpath).
 */
export function resolveConfinedLocalAssetPath(rootDir: string, rawRef: string, baseDir?: string): string | null {
  const trimmed = rawRef.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed.replace(/[?#][\s\S]*$/, ""));
  } catch {
    throw new InlineAssetError("invalid_reference", "Malformed asset reference.");
  }
  if (decoded === "") return null;
  if (decoded.includes("\0")) throw new InlineAssetError("invalid_reference", "Asset reference contains a NUL byte.");
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(baseDir ?? realRoot, decoded.replace(/\\/g, "/"));
  if (!inRoot(realRoot, candidate)) throw new InlineAssetError("path_escape", "Asset reference escapes the root directory.");
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realTarget.startsWith(realRoot + path.sep)) {
    throw new InlineAssetError("path_escape", "Asset reference resolves outside the root directory.");
  }
  return realTarget;
}

const dataUrl = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;
const escapeRawText = (value: string, tag: "script" | "style") =>
  value.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);

class AssetInliner {
  private totalBytes = 0;
  private readonly seen = new Set<string>();
  private readonly active = new Set<string>();
  private readonly cache = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly limits: InlineAssetLimits,
  ) {}

  private async load(file: string, kind: "file" | "script" | "stylesheet", depth: number): Promise<string | null> {
    if (this.active.has(file)) return null;
    const key = `${kind}:${file}`;
    if (!this.seen.has(file)) {
      if (this.seen.size >= this.limits.maxAssets) {
        throw new InlineAssetError("too_many_assets", `More than ${this.limits.maxAssets} assets referenced.`);
      }
      this.seen.add(file);
    }
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new InlineAssetError("not_a_file", "Asset is not a regular file.");
    if (stat.size > this.limits.maxSingleBytes) {
      throw new InlineAssetError("asset_too_large", `Asset exceeds ${this.limits.maxSingleBytes} bytes.`);
    }
    if (this.totalBytes + stat.size > this.limits.maxTotalBytes) {
      throw new InlineAssetError("total_too_large", `Inlined assets exceed ${this.limits.maxTotalBytes} bytes.`);
    }
    this.totalBytes += stat.size; // charged on every use, so repeated references cannot amplify output
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const bytes = await fs.promises.readFile(file);
    let result: string;
    if (kind === "stylesheet") {
      if (depth > this.limits.maxDepth) throw new InlineAssetError("depth_exceeded", "Stylesheet imports are nested too deeply.");
      this.active.add(file);
      try {
        result = await this.css(bytes.toString("utf8"), path.dirname(file), depth);
      } finally {
        this.active.delete(file);
      }
    } else if (kind === "script") {
      result = bytes.toString("utf8");
    } else {
      result = dataUrl(MIME_BY_EXTENSION[path.extname(file).toLowerCase()] ?? "application/octet-stream", bytes);
    }
    this.cache.set(key, result);
    return result;
  }

  private async asset(ref: string, baseDir: string, kind: "file" | "script" | "stylesheet", depth: number) {
    const file = resolveConfinedLocalAssetPath(this.root, ref, baseDir);
    return file === null ? null : this.load(file, kind, depth);
  }

  /** Inlines @import (as nested CSS text) and url() (as data URLs). `depth` is this sheet's nesting level. */
  async css(source: string, baseDir: string, depth: number): Promise<string> {
    let output = "";
    let at = 0;
    for (const match of source.matchAll(CSS_REFERENCE)) {
      const imported = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5];
      const referenced = match[7] ?? match[8] ?? match[9];
      let replacement: string | null = null;
      if (imported !== undefined) {
        const css = await this.asset(imported, baseDir, "stylesheet", depth + 1);
        const media = (match[6] ?? "").trim();
        if (css !== null) replacement = media !== "" && !/[{}<>]/.test(media) ? `@media ${media}{${css}}` : css;
      } else if (referenced !== undefined) {
        const url = await this.asset(referenced, baseDir, "file", depth);
        if (url !== null) replacement = `url(${url})`;
      }
      if (replacement === null) continue;
      output += source.slice(at, match.index) + replacement;
      at = match.index + match[0].length;
    }
    return output + source.slice(at);
  }

  async rewrite(html: string): Promise<string> {
    const markup = new RegExp(MARKUP.source, "g");
    let output = "";
    let at = 0;
    for (let match = markup.exec(html); match; match = markup.exec(html)) {
      if (match[1] === undefined) continue;
      const name = match[1];
      const element = name.toLowerCase();
      let body = match[2] ?? "";
      const end = match.index + match[0].length;
      output += html.slice(at, match.index);
      at = end;
      const style = attr(body, "style");
      if (style) {
        const css = await this.css(style.value, this.root, 0);
        body = body.slice(0, style.start) + `style="${css.replace(/"/g, "&quot;")}"` + body.slice(style.end);
      }
      const src = attr(body, "src");
      const href = attr(body, "href");
      if (element === "link" && href && /(?:^|\s)stylesheet(?:\s|$)/i.test(attr(body, "rel")?.value ?? "")) {
        const css = await this.asset(href.value, this.root, "stylesheet", 1);
        if (css !== null) {
          const media = attr(body, "media");
          output += `<style${media && !/["<>]/.test(media.value) ? ` media="${media.value}"` : ""}>${escapeRawText(css, "style")}</style>`;
          continue;
        }
      }
      if (element === "img" && src) {
        const url = await this.asset(src.value, this.root, "file", 0);
        if (url !== null) body = body.slice(0, src.start) + `src="${url}"` + body.slice(src.end);
      }
      let scriptText: string | null = null;
      if (element === "script" && src) {
        scriptText = await this.asset(src.value, this.root, "script", 0);
        if (scriptText !== null) body = withoutAttr(body, src);
      }
      output += `<${name}${body}>`;
      if (!RAW_TEXT_ELEMENTS.has(element)) continue;
      const close = new RegExp(`</${element}\\s*>`, "i").exec(html.slice(end));
      const contentEnd = close ? end + close.index : html.length;
      const content = html.slice(end, contentEnd);
      if (scriptText !== null) output += escapeRawText(scriptText, "script");
      else output += element === "style" ? escapeRawText(await this.css(content, this.root, 0), "style") : content;
      at = contentEnd;
      markup.lastIndex = contentEnd;
    }
    return output + html.slice(at);
  }
}

/**
 * Inlines local `<script src>`, `<link rel="stylesheet">`, `<img src>` and CSS `url()` /
 * `@import` references (relative to `rootDir`) so the document is self-contained.
 * Scripts and stylesheets become inline text (a strict CSP allows inline only); images and
 * fonts become data: URLs. Throws {@link InlineAssetError} on any confinement or budget breach.
 */
export async function inlineLocalAssets(
  html: string,
  rootDir: string,
  options: { limits?: Partial<InlineAssetLimits> } = {},
): Promise<string> {
  const requested = options.limits ?? {};
  const limits: InlineAssetLimits = {
    maxTotalBytes: Math.min(requested.maxTotalBytes ?? MAX_TOTAL_INLINED_BYTES, MAX_TOTAL_INLINED_BYTES),
    maxSingleBytes: Math.min(requested.maxSingleBytes ?? MAX_SINGLE_ASSET_BYTES, MAX_SINGLE_ASSET_BYTES),
    maxAssets: Math.min(requested.maxAssets ?? MAX_INLINED_ASSETS, MAX_INLINED_ASSETS),
    maxDepth: Math.min(requested.maxDepth ?? MAX_INLINE_DEPTH, MAX_INLINE_DEPTH),
  };
  return new AssetInliner(fs.realpathSync(rootDir), limits).rewrite(html);
}
