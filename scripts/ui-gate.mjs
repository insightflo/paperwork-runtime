import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";
import { installApiMocks, launchGateBrowser, startStaticDistServer } from "./ui-gate-fixtures.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

function parseArgs(argv) {
  const opts = { dist: path.resolve(repoRoot, "ui/dist"), screenshots: null, skipStatic: false, url: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-static") opts.skipStatic = true;
    else if (arg === "--dist" || arg === "--screenshots" || arg === "--url") {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      const value = argv[++i];
      if (arg === "--dist") opts.dist = value;
      else if (arg === "--screenshots") opts.screenshots = value;
      else opts.url = value.replace(/\/+$/, "");
    } else throw new Error(`unknown flag: ${arg}`);
  }
  return opts;
}

function contrastScript() {
  const parse = (value) => {
    const match = value.match(/rgba?\(([^)]+)\)/);
    if (!match) return null;
    const parts = match[1].split(/[\s,/]+/).filter(Boolean).map((part) => Number.parseFloat(part));
    if (parts.length >= 4 && parts[3] === 0) return [255, 255, 255];
    return parts.slice(0, 3);
  };
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (rgb) => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
  const style = getComputedStyle(document.body);
  const fg = parse(style.color);
  const bg = parse(style.backgroundColor);
  if (!fg || !bg) return 0;
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  };
  const assert = (condition, message) => { if (!condition) throw new Error(message); };

  await check("static UI gates", async () => {
    if (opts.skipStatic) return;
    for (const args of [[path.resolve(repoRoot, "scripts/check-ui-foundation.mjs")], [path.resolve(repoRoot, "scripts/check-frontend-checklist.mjs"), "--strict"]]) {
      const run = spawnSync(process.execPath, args, { stdio: "inherit", cwd: repoRoot });
      assert(run.status === 0, `${args[0]} exited ${run.status}`);
    }
  });

  let server = null;
  let browser = null;
  try {
    if (!opts.url) server = await startStaticDistServer(opts.dist);
    const baseUrl = opts.url ?? server.baseUrl;
    browser = await launchGateBrowser(chromium);
    const context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const failedApi = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
    page.on("requestfailed", (request) => { if (request.url().includes("/api/")) failedApi.push(`${request.url()} ${request.failure()?.errorText ?? "failed"}`); });
    page.on("response", (response) => { if (response.url().includes("/api/") && response.status() >= 400) failedApi.push(`${response.url()} HTTP ${response.status()}`); });
    await installApiMocks(page, baseUrl);
    if (opts.screenshots) fs.mkdirSync(path.resolve(opts.screenshots), { recursive: true });
    const shot = async (name) => { if (opts.screenshots) await page.screenshot({ path: path.join(path.resolve(opts.screenshots), name) }); };
    const navDashboard = async () => {
      await page.goto(`${baseUrl}/dashboard`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("main#main-content", { timeout: 15_000 });
      await page.waitForTimeout(1100);
    };
    await navDashboard();

    await check("tokens and reduced motion", async () => {
      const facts = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        let reduced = false;
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            for (const rule of Array.from(sheet.cssRules)) if (rule.cssText.includes("prefers-reduced-motion")) reduced = true;
          } catch { /* same-origin static bundle */ }
        }
        return {
          tokens: ["--pw-token-bg-surface", "--pw-token-text-primary", "--pw-token-border", "--pw-token-accent"].map((name) => [name, style.getPropertyValue(name).trim()]),
          reduced,
        };
      });
      for (const [name, value] of facts.tokens) assert(value.length > 0, `${name} is empty`);
      assert(facts.reduced, "prefers-reduced-motion media rule missing");
    });

    await check("dark mode contrast", async () => {
      assert(await page.evaluate(() => document.documentElement.classList.contains("dark")), "html.dark missing");
      const ratio = await page.evaluate(contrastScript);
      assert(ratio >= 7, `body contrast ${ratio.toFixed(2)}:1 below 7.0:1`);
      await shot("dark-dashboard.png");
    });

    await check("light mode contrast and persistence", async () => {
      await page.click('button[aria-label="Switch to light mode"]');
      await page.waitForFunction(() => !document.documentElement.classList.contains("dark"));
      assert(await page.evaluate(() => localStorage.getItem("paperwork.theme")) === "light", "paperwork.theme is not light");
      const ratio = await page.evaluate(contrastScript);
      assert(ratio >= 7, `body contrast ${ratio.toFixed(2)}:1 below 7.0:1`);
      await navDashboard();
      assert(await page.evaluate(() => !document.documentElement.classList.contains("dark") && localStorage.getItem("paperwork.theme") === "light"), "light mode did not persist after reload");
      await shot("light-dashboard.png");
    });

    await check("layout overflow compact sidebar and SVG integrity", async () => {
      const audit = async (width) => {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(100);
        return page.evaluate(() => {
          const root = document.documentElement;
          const main = document.querySelector("main#main-content");
          const header = document.querySelector("header,.cockpit-header-slot");
          const visible = (el) => {
            const style = getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const overlap = (() => {
            if (!header || !main) return false;
            const a = header.getBoundingClientRect();
            const b = main.getBoundingClientRect();
            return Math.min(a.right, b.right) > Math.max(a.left, b.left) + 1 && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) + 1;
          })();
          const badSvg = Array.from(document.querySelectorAll("svg")).filter((svg) => {
            if (!visible(svg)) return false;
            const rect = svg.getBoundingClientRect();
            return rect.width <= 0 || rect.height <= 0;
          }).length;
          const bars = Array.from(document.querySelectorAll('svg[viewBox="0 0 120 10"]')).filter(visible);
          const barBad = bars.filter((svg) => {
            const rect = svg.getBoundingClientRect();
            const line = svg.querySelector("line");
            return svg.getAttribute("preserveAspectRatio") !== "none" || rect.width < 80 || !line || line.getAttribute("vector-effect") !== "non-scaling-stroke";
          }).length;
          return { overflow: root.scrollWidth <= root.clientWidth + 1, overlap, badSvg, bars: bars.length, barBad };
        });
      };
      for (const width of [1440, 1200]) {
        const state = await audit(width);
        assert(state.overflow, `horizontal overflow at ${width}px`);
        assert(!state.overlap, `topbar overlaps main at ${width}px`);
        assert(state.badSvg === 0, `${state.badSvg} visible SVG element(s) have zero size at ${width}px`);
        assert(state.bars >= 1, `UsageSegmentedBarSvg missing at ${width}px`);
        assert(state.barBad === 0, `${state.barBad} usage bar integrity failure(s) at ${width}px`);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => localStorage.setItem("paperwork.navWidth", "88"));
      await navDashboard();
      const compact = await page.evaluate(() => {
        const root = document.documentElement;
        const rings = Array.from(document.querySelectorAll("svg")).filter((svg) => svg.querySelector('[data-ring="subscription"]'));
        return {
          marked: Boolean(document.querySelector('[data-compact-nav="true"]')),
          overflow: root.scrollWidth <= root.clientWidth + 1,
          ringVisible: rings.some((svg) => svg.getBoundingClientRect().width > 0 && svg.getBoundingClientRect().height > 0),
        };
      });
      assert(compact.marked, "compact nav marker missing");
      assert(compact.overflow, "horizontal overflow in compact sidebar");
      assert(compact.ringVisible, "SidebarDualRingSvg missing in compact sidebar");
      await shot("light-compact.png");
      await page.evaluate(() => localStorage.setItem("paperwork.navWidth", "224"));
      await navDashboard();
    });

    await check("accessibility and modal keyboard roundtrip", async () => {
      assert(await page.locator('a[href="#main-content"]').count() > 0, "skip link missing");
      assert(await page.locator("main#main-content").count() > 0, "main#main-content missing");
      await page.click('button[aria-label="Keyboard shortcuts"]');
      await page.waitForSelector('[data-shortcuts-dialog="true"]', { state: "visible", timeout: 5000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-shortcuts-dialog="true"]', { state: "detached", timeout: 5000 });
      await page.click('button[aria-label="Open command palette"]');
      await page.waitForSelector('[role="dialog"]', { state: "visible", timeout: 5000 });
      await page.keyboard.press("Escape");
      await page.waitForSelector('[role="dialog"]', { state: "detached", timeout: 5000 });
    });

    await page.waitForTimeout(250);
    await check("zero runtime errors", async () => {
      assert(pageErrors.length === 0, `page errors: ${pageErrors.slice(0, 3).join(" | ")}`);
      assert(consoleErrors.length === 0, `console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
      assert(failedApi.length === 0, `failed API requests: ${failedApi.slice(0, 3).join(" | ")}`);
    });
  } catch (error) {
    for (const name of ["tokens and reduced motion", "dark mode contrast", "light mode contrast and persistence", "layout overflow compact sidebar and SVG integrity", "accessibility and modal keyboard roundtrip", "zero runtime errors"]) {
      if (!results.some((result) => result.name === name)) results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
  }

  const ordered = ["static UI gates", "tokens and reduced motion", "dark mode contrast", "light mode contrast and persistence", "layout overflow compact sidebar and SVG integrity", "accessibility and modal keyboard roundtrip", "zero runtime errors"];
  for (const name of ordered) {
    const result = results.find((item) => item.name === name) ?? { ok: false, error: "not run" };
    console.log(`  ${result.ok ? "PASS" : "FAIL"}  ${name}${result.ok ? "" : ` — ${result.error}`}`);
  }
  const passed = results.filter((result) => result.ok).length;
  console.log(`ui-gate: ${passed}/7 checks passed`);
  process.exitCode = passed === 7 ? 0 : 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
