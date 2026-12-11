// Portions adapted from get-bb/bb (tests/render-invariants @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { defineConfig } from "@playwright/test";

// Isolated from tests/e2e/playwright.config.ts: no webServer. The specs run against a
// self-contained harness page, or against a live Paperwork at PAPERWORK_E2E_BASE_URL.
export default defineConfig({
  testDir: ".",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  retries: 0,
  fullyParallel: false,
  workers: 1,
  use: {
    headless: true,
    viewport: { width: 1440, height: 900 },
    // Optional: reuse an installed browser, e.g. PAPERWORK_E2E_BROWSER_CHANNEL=chrome.
    channel: process.env.PAPERWORK_E2E_BROWSER_CHANNEL || undefined,
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  outputDir: "./test-results",
  reporter: [["list"]],
});
