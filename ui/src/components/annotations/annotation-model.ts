// Portions adapted from get-bb/bb (plugins/agent-annotations/page-script.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT

export interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PinnedAnnotationPayload {
  id: string;
  number: number;
  selector: string;
  componentName: string | null;
  sourceHint: string | null;
  comment: string;
  /** Element bounds relative to the annotated container, in CSS px. */
  rect: AnnotationRect;
}

const MAX_SELECTOR_DEPTH = 6;
const MAX_FIBER_HOPS = 40;

function cssEscape(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
}

function selectorPart(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const testId = el.getAttribute("data-testid");
  if (testId) return `${tag}[data-testid="${testId.replace(/["\\]/g, "\\$&")}"]`;
  const classes = [...el.classList].filter((name) => /^[a-zA-Z][\w-]{0,40}$/.test(name)).slice(0, 2);
  const parent = el.parentElement;
  const sameTag = parent ? [...parent.children].filter((child) => child.tagName === el.tagName) : [];
  const nth = sameTag.length > 1 ? `:nth-of-type(${sameTag.indexOf(el) + 1})` : "";
  return `${tag}${classes.map((name) => `.${cssEscape(name)}`).join("")}${nth}`;
}

/** Builds a short, stable CSS selector (id-anchored when possible) for an element. */
export function buildElementSelector(el: Element): string {
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current.tagName !== "HTML" && parts.length < MAX_SELECTOR_DEPTH) {
    if (current.id) {
      parts.unshift(`#${cssEscape(current.id)}`);
      break;
    }
    if (current.tagName === "BODY") {
      parts.unshift("body");
      break;
    }
    parts.unshift(selectorPart(current));
    current = current.parentElement;
  }
  return parts.join(" > ");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return (typeof value === "object" || typeof value === "function") && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function fiberTypeName(type: unknown): string | null {
  const record = asRecord(type);
  if (!record) return null;
  if (typeof type === "function") {
    const name = (record.displayName as unknown) ?? (record.name as unknown);
    return typeof name === "string" && /^[A-Z]/.test(name) ? name : null;
  }
  const display = record.displayName;
  if (typeof display === "string" && /^[A-Z]/.test(display)) return display;
  // memo() / forwardRef() wrappers keep the wrapped component on `type` / `render`.
  return fiberTypeName(record.type) ?? fiberTypeName(record.render);
}

/**
 * Read-only lookup of the nearest named React component that rendered `el`, via the
 * `__reactFiber$…` expando React attaches to host nodes. Never writes to the DOM node
 * or the fiber tree; returns null when React internals are absent or unrecognized.
 */
export function readReactFiberComponentName(el: Element): string | null {
  const record = asRecord(el);
  if (!record) return null;
  const key = Object.keys(record).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? asRecord(record[key]) : null;
  for (let hops = 0; fiber && hops < MAX_FIBER_HOPS; hops++) {
    const name = fiberTypeName(fiber.type);
    if (name) return name;
    fiber = asRecord(fiber.return);
  }
  return null;
}

/** Optional author-provided source hint (`data-source` / `data-source-hint`) on or above the element. */
export function readSourceHint(el: Element): string | null {
  const hinted = el.closest("[data-source-hint],[data-source]");
  const value = hinted?.getAttribute("data-source-hint") ?? hinted?.getAttribute("data-source");
  return value ? value.slice(0, 200) : null;
}

const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}[\]<>#|~]/g, "\\$&");

function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${text.startsWith("`") || text.endsWith("`") ? ` ${text} ` : text}${fence}`;
}

/** Deterministic Markdown (pins ordered by their number, then id; renumbered 1..n) for agent threads. */
export function formatAnnotationsAsMarkdown(
  pins: readonly PinnedAnnotationPayload[],
  options: { title?: string } = {},
): string {
  if (pins.length === 0) return "";
  const ordered = [...pins].sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  const lines = [`## ${escapeMarkdown(options.title ?? "UI annotations")}`, ""];
  ordered.forEach((pin, index) => {
    lines.push(`### ${index + 1}. ${pin.componentName ? codeSpan(pin.componentName) : "Element"}`);
    lines.push(`- Selector: ${codeSpan(pin.selector)}`);
    if (pin.sourceHint) lines.push(`- Source: ${codeSpan(pin.sourceHint)}`);
    const { x, y, width, height } = pin.rect;
    lines.push(`- Bounds: ${Math.round(x)},${Math.round(y)} ${Math.round(width)}×${Math.round(height)}`);
    lines.push("");
    for (const line of pin.comment.trim().split(/\r?\n/)) lines.push(`> ${escapeMarkdown(line)}`);
    lines.push("");
  });
  return lines.join("\n").trimEnd() + "\n";
}
