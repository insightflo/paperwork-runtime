// Portions adapted from get-bb/bb (tests/render-invariants/src/{typing,idle}.test.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
//
// Render-invariant suite. Without PAPERWORK_E2E_BASE_URL it runs against a deterministic,
// self-contained React harness (bundled in memory with esbuild, development build so the
// fiber PerformedWork flag is set). With PAPERWORK_E2E_BASE_URL it targets a live Paperwork
// UI served by a build that keeps fiber flags (dev/profiling); optionally set
// PAPERWORK_E2E_TYPING_SELECTOR + PAPERWORK_E2E_TYPING_CONTAINER to run the typing check.
import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import {
  attachRenderProbe,
  rerenderedOutside,
  summarizeOutsideRenders,
  type RenderSession,
} from "./render-session";

const LIVE_URL = process.env.PAPERWORK_E2E_BASE_URL;
const LIVE_TYPING = process.env.PAPERWORK_E2E_TYPING_SELECTOR;
const LIVE_CONTAINER = process.env.PAPERWORK_E2E_TYPING_CONTAINER;
const HARNESS_ORIGIN = "http://render-harness.test";
const UI_DIR = fileURLToPath(new URL("../../../ui/", import.meta.url));
const QUIET_WINDOW_MS = 1_500;
const KEYSTROKE_DELAY_MS = 40;

const HARNESS_SOURCE = `
import { createElement as h, memo, useState } from "react";
import { createRoot } from "react-dom/client";
const leaky = new URLSearchParams(location.search).has("leaky");
const Timeline = (props) => h("ul", { "data-timeline": "" }, [1, 2, 3].map((i) => h("li", { key: i }, "row " + i + (props.draft ?? ""))));
const StaticTimeline = memo(() => h(Timeline, {}));
function Composer({ value, onChange }) {
  // Non-leaky: the draft lives here, so typing re-renders only the composer subtree.
  const [local, setLocal] = useState("");
  const set = onChange ?? setLocal;
  return h("div", { "data-composer-box": "" }, h("textarea", { id: "composer", value: onChange ? value : local, onChange: (e) => set(e.target.value) }));
}
function App() {
  const [draft, setDraft] = useState("");
  return h("main", null,
    h("div", { className: "spinner", style: { animation: "spin 1s linear infinite", width: 12, height: 12, background: "#000" } }),
    leaky ? h(Timeline, { draft: draft.length }) : h(StaticTimeline),
    h(Composer, leaky ? { value: draft, onChange: setDraft } : {}));
}
createRoot(document.getElementById("root")).render(h(App));
`;

const HARNESS_HTML = `<!doctype html><html><head><style>@keyframes spin{to{transform:rotate(360deg)}}@keyframes flash{to{background-color:red}}</style></head><body><div id="root"></div><script src="/harness.js"></script></body></html>`;

let bundlePromise: Promise<string> | undefined;
function harnessBundle(): Promise<string> {
  bundlePromise ??= build({
    stdin: { contents: HARNESS_SOURCE, resolveDir: UI_DIR, loader: "js" },
    bundle: true,
    write: false,
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"' },
    logLevel: "silent",
  }).then((result) => result.outputFiles[0]!.text);
  return bundlePromise;
}

async function open(page: Page, options: { leaky?: boolean } = {}): Promise<RenderSession> {
  const session = await attachRenderProbe(page);
  if (LIVE_URL) {
    await page.goto(LIVE_URL);
  } else {
    const js = await harnessBundle();
    await page.route(`${HARNESS_ORIGIN}/**`, (route) => {
      const isScript = new URL(route.request().url()).pathname === "/harness.js";
      return route.fulfill({
        contentType: isScript ? "text/javascript" : "text/html",
        body: isScript ? js : HARNESS_HTML,
      });
    });
    await page.goto(`${HARNESS_ORIGIN}/${options.leaky ? "?leaky=1" : ""}`);
  }
  await session.settle(300, 30_000);
  return session;
}

const typingTarget = LIVE_URL
  ? { selector: LIVE_TYPING, container: LIVE_CONTAINER }
  : { selector: "#composer", container: "[data-composer-box]" };

async function typeAndReport(session: RenderSession) {
  const { selector, container } = typingTarget;
  await session.page.click(selector!);
  await session.page.keyboard.type("a");
  await session.settle(300);
  await session.reset();
  await session.page.keyboard.type("bcdefgh", { delay: KEYSTROKE_DELAY_MS });
  await session.settle(300);
  return session.report({ container });
}

test.describe("render probe contract", () => {
  test("exposes the probe API and records commits", async ({ page }) => {
    const session = await open(page);
    const api = await page.evaluate(() =>
      Object.fromEntries(
        ["reset", "report", "settle", "activeNonCompositedAnimations"].map((name) => [
          name,
          typeof (window.__renderProbe as unknown as Record<string, unknown>)[name],
        ]),
      ),
    );
    expect(api).toEqual({
      reset: "function",
      report: "function",
      settle: "function",
      activeNonCompositedAnimations: "function",
    });
    const report = await session.report();
    expect(report.commitsSinceLoad).toBeGreaterThan(0);
    expect(report.errors).toEqual([]);
    expect(report.renders.length).toBeGreaterThan(0);
    expect(typeof report.lastCommitAt).toBe("number");
  });
});

test.describe("typing isolation", () => {
  test.skip(!!LIVE_URL && !(LIVE_TYPING && LIVE_CONTAINER), "live mode needs typing selector and container");

  test("typing re-renders nothing outside the input container", async ({ page }) => {
    const session = await open(page);
    const report = await typeAndReport(session);
    expect(report.commits).toBeGreaterThan(0);
    expect(summarizeOutsideRenders(rerenderedOutside(report))).toEqual([]);
  });

  test("control: the probe flags re-renders leaking outside the container", async ({ page }) => {
    test.skip(!!LIVE_URL, "harness-only control");
    const session = await open(page, { leaky: true });
    const outside = rerenderedOutside(await typeAndReport(session));
    expect(summarizeOutsideRenders(outside).join("\n")).toContain("Timeline");
  });
});

test.describe("idle quiet window", () => {
  test("no unsolicited commits and no non-composited infinite animations", async ({ page }) => {
    const session = await open(page);
    await session.reset();
    const before = (await session.report()).commits;
    await page.waitForTimeout(QUIET_WINDOW_MS);
    const report = await session.report();
    expect(report.commits - before).toBe(0);
    expect(summarizeOutsideRenders(report.renders)).toEqual([]);
    expect(await session.findRunawayAnimations()).toEqual([]);
  });

  test("control: a non-composited infinite animation is reported", async ({ page }) => {
    test.skip(!!LIVE_URL, "harness-only control");
    const session = await open(page);
    await page.evaluate(() => {
      const el = document.createElement("div");
      el.style.cssText = "width:10px;height:10px;animation:flash 1s linear infinite";
      document.body.appendChild(el);
    });
    const runaway = await session.findRunawayAnimations();
    expect(runaway.map((animation) => animation.name)).toEqual(["flash"]);
    expect(runaway[0]?.properties).toContain("backgroundColor");
  });
});
