// Portions adapted from get-bb/bb (tests/render-invariants/src/render-session.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";

const PROBE_SCRIPT = readFileSync(new URL("./render-probe.js", import.meta.url), "utf8");
const VIOLATION_LIST_LIMIT = 40;

export interface Render {
  name: string;
  mounted: boolean;
  location: string;
  insideContainer: boolean;
}

export interface RenderReport {
  commits: number;
  commitsSinceLoad: number;
  lastCommitAt: number;
  errors: string[];
  renders: Render[];
}

export interface RunawayAnimation {
  name: string;
  target: string;
  properties: string[];
}

export interface RenderSession {
  page: Page;
  reset(): Promise<void>;
  settle(quietMs?: number, timeoutMs?: number): Promise<void>;
  report(options?: { container?: string }): Promise<RenderReport>;
  findRunawayAnimations(): Promise<RunawayAnimation[]>;
}

// Must run before the first navigation so the hook exists when React injects itself.
export async function attachRenderProbe(page: Page): Promise<RenderSession> {
  await page.addInitScript({ content: PROBE_SCRIPT });
  return {
    page,
    reset: () => page.evaluate(() => window.__renderProbe.reset()),
    async settle(quietMs, timeoutMs) {
      await page.evaluate(([q, t]) => window.__renderProbe.settle(q, t), [quietMs, timeoutMs] as const);
    },
    async report(options = {}) {
      const report = (await page.evaluate(
        (container) => window.__renderProbe.report(container, 0),
        options.container ?? null,
      )) as RenderReport;
      if (report.commitsSinceLoad === 0) {
        throw new Error("The render probe saw no React commits; the probe is not attached to a React page.");
      }
      if (report.errors.length > 0) {
        throw new Error(`The render probe failed: ${report.errors.join("; ")}`);
      }
      return report;
    },
    findRunawayAnimations: () => findRunawayAnimations(page),
  };
}

export async function findRunawayAnimations(page: Page): Promise<RunawayAnimation[]> {
  return (await page.evaluate(() => window.__renderProbe.activeNonCompositedAnimations())) as RunawayAnimation[];
}

/** Re-renders (not first mounts) that happened outside the given container. */
export function rerenderedOutside(report: RenderReport): Render[] {
  return report.renders.filter((render) => !render.mounted && !render.insideContainer);
}

export function summarizeOutsideRenders(renders: readonly Render[]): string[] {
  const counts = new Map<string, number>();
  for (const render of renders) {
    const key = `${render.name} in ${render.location}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lines = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([key, count]) => `${count}x ${key}`);
  if (lines.length <= VIOLATION_LIST_LIMIT) return lines;
  return [...lines.slice(0, VIOLATION_LIST_LIMIT), `... ${lines.length - VIOLATION_LIST_LIMIT} more`];
}

declare global {
  interface Window {
    __renderProbe: {
      reset(): void;
      quietFor(): number;
      renderCount(): number;
      settle(quietMs?: number, timeoutMs?: number): Promise<number>;
      activeNonCompositedAnimations(): RunawayAnimation[];
      report(container: string | null, since?: number): RenderReport;
    };
  }
}
