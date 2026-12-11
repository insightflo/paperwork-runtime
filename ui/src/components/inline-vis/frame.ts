// Portions adapted from get-bb/bb (plugins/inline-vis/frame.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

export const FRAME_MIN_HEIGHT = 80;
export const FRAME_MAX_HEIGHT = 2000;
export const FRAME_HEIGHT_BEFORE_FIRST_REPORT = 224;
/** Sandbox flags for the preview iframe. NEVER add allow-same-origin / allow-top-navigation. */
export const FRAME_SANDBOX = "allow-scripts";
export const FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:;";

export interface FrameTheme {
  appearance: "light" | "dark";
  variables: Readonly<Record<string, string>>;
}

/** [variable inside the frame, host CSS custom property it is read from] */
export const FRAME_THEME_TOKENS: readonly (readonly [string, string])[] = [
  ["--background", "--background"],
  ["--foreground", "--foreground"],
  ["--muted", "--muted"],
  ["--muted-foreground", "--muted-foreground"],
  ["--card", "--card"],
  ["--card-foreground", "--card-foreground"],
  ["--popover", "--popover"],
  ["--popover-foreground", "--popover-foreground"],
  ["--primary", "--primary"],
  ["--primary-foreground", "--primary-foreground"],
  ["--secondary", "--secondary"],
  ["--secondary-foreground", "--secondary-foreground"],
  ["--accent", "--accent"],
  ["--accent-foreground", "--accent-foreground"],
  ["--border", "--border"],
  ["--input", "--input"],
  ["--ring", "--ring"],
  ["--destructive", "--destructive"],
  ["--destructive-foreground", "--destructive-foreground"],
  ["--success", "--pw-emerald"],
  ["--warning", "--pw-amber"],
  ["--brand", "--pw-cobalt"],
  ["--radius", "--radius"],
  ["--font-sans", "--font-sans"],
  ["--font-mono", "--font-mono"],
  ["--chart-1", "--chart-1"],
  ["--chart-2", "--chart-2"],
  ["--chart-3", "--chart-3"],
  ["--chart-4", "--chart-4"],
  ["--chart-5", "--chart-5"],
];

export function frameTheme(
  appearance: FrameTheme["appearance"],
  readToken: (name: string) => string,
): FrameTheme {
  const variables: Record<string, string> = {};
  for (const [name, token] of FRAME_THEME_TOKENS) {
    const value = readToken(token).trim();
    if (value.length > 0) variables[name] = value;
  }
  return { appearance, variables };
}

export function frameThemesEqual(left: FrameTheme, right: FrameTheme): boolean {
  const names = Object.keys(left.variables);
  return (
    left.appearance === right.appearance &&
    names.length === Object.keys(right.variables).length &&
    names.every((name) => left.variables[name] === right.variables[name])
  );
}

const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
const OPEN_LINK_METHOD = "ui/open-link";
const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";

export function frameThemeMessage(theme: FrameTheme) {
  return {
    jsonrpc: "2.0" as const,
    method: HOST_CONTEXT_CHANGED_METHOD,
    params: { theme: theme.appearance, styles: { variables: theme.variables } },
  };
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

export function readFrameContentHeight(data: unknown): number | undefined {
  if (field(data, "jsonrpc") !== "2.0") return undefined;
  if (field(data, "method") !== SIZE_CHANGED_METHOD) return undefined;
  const height = field(field(data, "params"), "height");
  return typeof height === "number" && Number.isFinite(height) && height > 0
    ? height
    : undefined;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

const INTERNAL_HOST_SUFFIX = /\.(?:localhost|local|localdomain|internal|intranet|lan|home|corp|arpa)$/;

/**
 * Returns the normalized URL only for public https: targets. Rejects every other
 * scheme, embedded credentials, localhost / intranet names, IPv6 literals and
 * private, loopback, link-local or reserved IPv4 literals.
 */
export function parseSafeFrameLink(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || host.startsWith("[") || host.includes(":")) return null;
  if (host === "localhost" || INTERNAL_HOST_SUFFIX.test(host)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return isPrivateIpv4(host) ? null : url.href;
  if (!host.includes(".")) return null;
  return url.href;
}

export function readFrameLinkRequest(
  data: unknown,
): { id: string | number; url: string } | undefined {
  if (field(data, "jsonrpc") !== "2.0") return undefined;
  if (field(data, "method") !== OPEN_LINK_METHOD) return undefined;
  const id = field(data, "id");
  const rawUrl = field(field(data, "params"), "url");
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  if (typeof rawUrl !== "string") return undefined;
  const url = parseSafeFrameLink(rawUrl);
  return url === null ? undefined : { id, url };
}

export function frameResult(id: string | number) {
  return { jsonrpc: "2.0" as const, id, result: {} };
}

export function frameError(id: string | number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code: -32000, message } };
}

export function clampFrameHeight(height: number): number {
  return Math.min(FRAME_MAX_HEIGHT, Math.max(FRAME_MIN_HEIGHT, Math.round(height)));
}

export function frameHeight(requested: number | null, contentHeight: number | undefined): number {
  if (contentHeight === undefined) {
    return clampFrameHeight(requested ?? FRAME_HEIGHT_BEFORE_FIRST_REPORT);
  }
  return clampFrameHeight(Math.min(contentHeight, requested ?? FRAME_MAX_HEIGHT));
}

const BASE_CSS =
  "html{background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono,ui-monospace,monospace)}" +
  ":where(:focus-visible){outline:2px solid var(--ring)}:focus-visible{outline-width:2px!important;outline-offset:-2px!important}";

const withoutCssTerminators = (value: string) => value.replace(/[;{}<>]/g, "");

function rootRule(theme: FrameTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name]) => /^--[a-z0-9-]+$/.test(name))
    .map(([name, value]) => `${name}:${withoutCssTerminators(value)};`)
    .join("");
  return `:root{color-scheme:${theme.appearance};${declarations}}`;
}

// Runs inside the sandboxed frame: applies theme updates (only from the host window),
// reports its content height, and forwards link clicks to the host for confirmation.
const BOOTSTRAP_SCRIPT = `(function(){var s=document.getElementById("pw-theme"),n=0;if(!s||window.parent===window)return;var b=${JSON.stringify(BASE_CSS)};function a(t){if(!t||typeof t!=="object"||!t.variables||typeof t.variables!=="object")return;var c=":root{color-scheme:"+(t.appearance==="light"?"light":"dark")+";";for(var k in t.variables){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(t.variables[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}"+b;}window.addEventListener("message",function(e){var d=e.data,p=d&&d.params;if(e.source===window.parent&&d&&d.jsonrpc==="2.0"&&d.method===${JSON.stringify(HOST_CONTEXT_CHANGED_METHOD)}&&p&&p.styles)a({appearance:p.theme,variables:p.styles.variables});});document.addEventListener("click",function(e){var l=e.isTrusted?e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}):null,u;if(!l)return;var r=l.getAttribute("href");if(r.charAt(0)==="#"){e.preventDefault();location.hash=r;return;}try{u=new URL(r,document.baseURI);}catch(x){return;}e.preventDefault();if(!/^https?:$/.test(u.protocol))return;window.parent.postMessage({jsonrpc:"2.0",id:"pw-link-"+(++n),method:${JSON.stringify(OPEN_LINK_METHOD)},params:{url:u.href}},"*");},true);var h,o,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(SIZE_CHANGED_METHOD)},params:{height:v}},"*");};if(window.ResizeObserver){o=new ResizeObserver(z);o.observe(document.documentElement);}document.addEventListener("DOMContentLoaded",function(){if(o&&document.body)o.observe(document.body);z();});window.addEventListener("load",z);})();`;

function headMarkup(scan: string, theme: FrameTheme): string {
  return [
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`,
    /<meta\s[^>]*charset/i.test(scan.slice(0, 4096)) ? "" : '<meta charset="utf-8">',
    /<meta\s[^>]*name\s*=\s*["']?viewport/i.test(scan)
      ? ""
      : '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style id="pw-theme">${rootRule(theme)}${BASE_CSS}</style>`,
    `<script>${BOOTSTRAP_SCRIPT}</script>`,
  ].join("");
}

/** Blank out comments, raw-text elements and <template> so structural scans only see real markup. */
function blankNonMarkup(html: string): string {
  const scan = html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)|<plaintext\b[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );
  return scan.replace(/<template\b[\s\S]*?(?:<\/template\s*>|$)/gi, (match) => " ".repeat(match.length));
}

/**
 * Wraps untrusted preview HTML in a document whose very first head element is a strict
 * CSP <meta> (so nothing from the preview can run before it), followed by the theme
 * styles and the bootstrap reporter. The preview's own <html>/<head> tags are merged
 * by the HTML parser afterwards.
 */
export function frameDocument(html: string, options: { theme: FrameTheme }): string {
  const markup = headMarkup(blankNonMarkup(html), options.theme);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
  const rest = html.slice(doctype.length);
  return `${doctype || "<!doctype html>"}<head>${markup}</head>${rest}`;
}
