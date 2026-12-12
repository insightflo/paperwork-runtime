/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import { Card } from "../components/ui/card";
import { CommandDialog } from "../components/ui/command";
import { Tabs, TabsList, TabsTrigger } from "../components/ui/tabs";
import { OperatorDecisionOptions } from "../components/OperatorDecisionOptions";
import { PageSkeleton } from "../components/PageSkeleton";
import { ToastViewport } from "../components/ToastViewport";

vi.mock("../context/ToastContext", () => ({
  useToast: () => ({
    toasts: [{ id: "t1", title: "Saved", body: "ok", tone: "info", ttlMs: 1000, createdAt: 0 }],
    dismissToast: () => undefined,
    pauseToast: () => undefined,
    resumeToast: () => undefined,
  }),
}));

const UI_SRC = resolve(process.cwd(), process.cwd().endsWith("/ui") ? "src" : "ui/src");
const css = readFileSync(resolve(UI_SRC, "index.css"), "utf8");

/** Return the body of the first top-level `@theme ... { ... }` block whose header matches. */
function themeBlock(header: RegExp): string {
  const match = header.exec(css);
  if (!match) throw new Error(`missing block ${header}`);
  const start = css.indexOf("{", match.index);
  const end = css.indexOf("\n}", start);
  return css.slice(start + 1, end);
}

function classesOf(html: string, selector: RegExp): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<[a-z0-9]+\b[^>]*\bclass="([^"]*)"[^>]*>/g)) {
    if (selector.test(m[0])) out.push(m[1]);
  }
  return out;
}

const hasClass = (value: string, cls: string) => value.split(/\s+/).includes(cls);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

describe("UI radius polish guard (concentric scale)", () => {
  it("defines a strictly ascending radius scale in the non-inline @theme", () => {
    const body = themeBlock(/@theme\s*\{/);
    const expected: Array<[string, number]> = [
      ["xs", 4], ["sm", 8], ["md", 10], ["lg", 14], ["xl", 16], ["2xl", 20],
    ];
    let previous = 0;
    for (const [name, px] of expected) {
      expect(body).toContain(`--radius-${name}: ${px}px;`);
      expect(px).toBeGreaterThan(previous);
      previous = px;
    }
  });

  it("does not redefine sm/md/lg/xl radii inside @theme inline", () => {
    const inline = themeBlock(/@theme\s+inline\s*\{/);
    for (const name of ["sm", "md", "lg", "xl"]) {
      expect(inline).not.toContain(`--radius-${name}:`);
    }
  });

  it("keeps cockpit-strip tactile cards on the xl radius", () => {
    expect(css).toMatch(/\.cockpit-strip\.tactile-card\s*\{\s*border-radius:\s*var\(--radius-xl\);\s*\}/);
  });

  it("rounds Card root with rounded-xl", () => {
    const html = renderToStaticMarkup(createElement(Card, null, "x"));
    const [cls] = classesOf(html, /data-slot="card"/);
    expect(hasClass(cls, "rounded-xl")).toBe(true);
  });

  it("rounds default tabs but keeps line variant flat", () => {
    const render = (variant: "default" | "line") =>
      renderToStaticMarkup(
        createElement(Tabs, { defaultValue: "a" },
          createElement(TabsList, { variant }, createElement(TabsTrigger, { value: "a" }, "A"))),
      );
    const [defaultList] = classesOf(render("default"), /data-slot="tabs-list"/);
    expect(hasClass(defaultList, "rounded-lg")).toBe(true);
    expect(hasClass(defaultList, "p-1")).toBe(true);
    const [lineList] = classesOf(render("line"), /data-slot="tabs-list"/);
    expect(hasClass(lineList, "rounded-none")).toBe(true);
    const [trigger] = classesOf(render("line"), /data-slot="tabs-trigger"/);
    expect(hasClass(trigger, "rounded-md")).toBe(true);
    expect(trigger).toContain("group-data-[variant=line]/tabs-list:rounded-none");
  });

  it("matches CommandDialog inner command radius with DialogContent (rounded-2xl, p-0)", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(createElement(CommandDialog, { open: true, onOpenChange: () => undefined }, "body"));
    });
    const inner = document.querySelector('[data-slot="command"]');
    const content = document.querySelector('[data-slot="dialog-content"]');
    expect(inner?.className.split(/\s+/)).toContain("rounded-2xl");
    expect(content?.className.split(/\s+/)).toEqual(expect.arrayContaining(["rounded-2xl", "p-0"]));
    act(() => root.unmount());
    container.remove();
  });

  it("renders ToastViewport with rounded-xl cards and rounded-sm inner controls", () => {
    const html = renderToStaticMarkup(createElement(ToastViewport));
    const toast = classesOf(html, /pointer-events-auto/).find((c) => hasClass(c, "rounded-xl"));
    expect(toast).toBeDefined();
    expect(classesOf(html, /py-2"/).some((c) => hasClass(c, "py-2") && !hasClass(c, "py-2.5"))).toBe(true);
    expect(html).not.toContain("py-2.5");
    expect(classesOf(html, /<button/).some((c) => hasClass(c, "rounded-sm"))).toBe(true);
  });

  it("rounds OperatorDecisionOptions cards and the recommended badge", () => {
    const decision = {
      interactionType: "single_select",
      definition: {
        options: [{
          id: "o1", label: "Option", description: null, facts: [], evidenceRefs: [],
          recommended: true, recommendationReason: null,
        }],
      },
    } as unknown as OperatorDecisionView;
    const html = renderToStaticMarkup(
      createElement(OperatorDecisionOptions, {
        decision, selectedOptionIds: [], onToggle: () => undefined, disabled: false,
        descriptionId: "d", errorId: "e", commonFacts: [],
      }),
    );
    const card = classesOf(html, /data-operator-decision-option=/);
    expect(card.some((c) => hasClass(c, "rounded-lg"))).toBe(true);
    const badge = classesOf(html, /data-operator-decision-recommended/);
    expect(badge.some((c) => hasClass(c, "rounded-full"))).toBe(true);
  });

  it("renders PageSkeleton wrappers rounded-xl and rows rounded-md (no forced rounded-none)", () => {
    const inbox = renderToStaticMarkup(createElement(PageSkeleton, { variant: "inbox" }));
    const wrapper = classesOf(inbox, /space-y-1/).filter((c) => hasClass(c, "rounded-xl"));
    expect(wrapper.length).toBeGreaterThan(0);
    expect(wrapper.every((c) => hasClass(c, "overflow-hidden"))).toBe(true);
    const inboxRows = classesOf(inbox, /h-14 w-full/);
    expect(inboxRows.length).toBeGreaterThan(0);
    expect(inboxRows.every((c) => hasClass(c, "rounded-md") && !hasClass(c, "rounded-none"))).toBe(true);
    for (const variant of ["list", "issues-list"] as const) {
      const html = renderToStaticMarkup(createElement(PageSkeleton, { variant }));
      const rows = classesOf(html, /h-11 w-full/);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((c) => hasClass(c, "rounded-md") && !hasClass(c, "rounded-none"))).toBe(true);
    }
  });
});
