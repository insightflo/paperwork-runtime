import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MIME = new Map(Object.entries({
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8", ".map": "application/json; charset=utf-8",
}));

function sendFile(res, file) {
  res.writeHead(200, { "content-type": MIME.get(path.extname(file).toLowerCase()) ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

export function startStaticDistServer(distDir) {
  const root = path.resolve(distDir);
  const index = path.join(root, "index.html");
  if (!fs.existsSync(index)) {
    throw new Error(`UI dist is missing ${index}. Run pnpm --filter @paperwork/ui build first.`);
  }
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    const candidate = path.resolve(root, `.${pathname}`);
    const file = candidate.startsWith(`${root}${path.sep}`) && fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : index;
    sendFile(res, file);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ baseUrl: `http://127.0.0.1:${address.port}`, close: () => new Promise((done) => server.close(done)) });
    });
  });
}

function executableCandidates(dir) {
  const out = [];
  const walk = (current, depth) => {
    if (depth > 5) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (/^(chrome-headless-shell|chrome|chromium|Chromium)$/.test(entry.name) && fs.existsSync(file)) out.push(file);
    }
  };
  try { walk(dir, 0); } catch { /* missing cache */ }
  return out;
}

export function findChromiumExecutable() {
  const homes = [path.join(os.homedir(), "Library/Caches/ms-playwright"), path.join(os.homedir(), ".cache/ms-playwright")];
  const dirs = [];
  for (const home of homes) {
    try {
      dirs.push(...fs.readdirSync(home, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^chromium(?:_headless_shell)?-\d+/.test(entry.name))
        .map((entry) => path.join(home, entry.name)));
    } catch { /* missing cache */ }
  }
  dirs.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const fixed = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/google-chrome"];
  return [...dirs.flatMap(executableCandidates), ...fixed].find((file) => fs.existsSync(file)) ?? null;
}

export async function launchGateBrowser(chromium) {
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const executablePath = findChromiumExecutable();
    if (!executablePath) throw error;
    return chromium.launch({ headless: true, executablePath });
  }
}

const now = "2026-01-01T00:00:00.000Z";
const company = {
  id: "c1", name: "Paperwork Gate", description: null, status: "active", issuePrefix: "PW", issueCounter: 0,
  pauseReason: null, pausedAt: null, requireBoardApprovalForNewAgents: false, brandColor: null, logoAssetId: null, logoUrl: null,
  timezone: "UTC", workProductRoot: null, defaultLanguage: "en", budgetMonthlyCents: 10000, spentMonthlyCents: 4000,
  myRole: "owner", createdAt: now, updatedAt: now,
};
const telemetryBucket = {
  bucketStart: now, bucketEnd: now, totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
  costCents: 0, runs: 0, byModel: {},
};
const telemetry = {
  window: "1h", windowMinutes: 60, bucketMinutes: 5, generatedAt: now,
  velocity: { tokensPerHour: 0, peakTokensPerHour: 0, totalTokens: 0, avgTokensPerBucket: 0, totalCostCents: 0, totalRuns: 0 },
  host: { cpuPct: 4, memPct: 32, memUsedGb: 8, memTotalGb: 24, loadAvg1m: 1, activeRuns: 0, activeAgents: 0, hostname: "gate-host" },
  models: [], buckets: [telemetryBucket], projectShares: [], agentShares: [], liveSessions: [], sessions: [],
};
const dgateSnapshot = {
  timestamp: now, scope: "paperwork-internal", db_live: true, total_forks: 0, open_forks: 0,
  outcomes: { success: 0, failure: 0, cancelled: 0 }, effort_level: null, host_process_count: 0, mapped_count: 0,
  providers: [], repos: [], routes: [], active_gates: [], lead: null, verifiers: [], advisors: [], workers: [],
  local_repo: null, system: { cpu_pct: 4, mem_pct: 32, active_processes: 0 }, recent_events: [],
};
const costProviders = ["anthropic", "openai"].map((provider, index) => ({
  provider, biller: provider, billingType: "subscription_included", model: index === 0 ? "claude-sonnet" : "gpt-5",
  costCents: index === 0 ? 2400 : 1600, apiRunCount: 0, subscriptionRunCount: index === 0 ? 8 : 6,
  inputTokens: 1000, cachedInputTokens: 200, outputTokens: 400, subscriptionInputTokens: 1000,
  subscriptionCachedInputTokens: 200, subscriptionOutputTokens: 400,
}));
const budgetPolicy = {
  policyId: "bp1", scopeType: "company", scopeId: "c1", scopeName: "Paperwork Gate", windowKind: "calendar_month_utc", metric: "billed_cents",
  amount: 10000, observedAmount: 4000, remainingAmount: 6000, utilizationPercent: 40, warnPercent: 80, status: "ok", isActive: true,
};
const harnessReport = {
  summary: { totalRuns: 0, successRate: 1, avgDurationMs: 0, p90DurationMs: 0, selfBlockCancels: 0, lockTimeouts: 0, highTokenRuns: 0, slowRuns: 0 },
  bottlenecks: [],
};

function fixtures() {
  return new Map(Object.entries({
    "/api/health": { status: "ok", deploymentMode: "local_trusted", version: "0.0.0-gate" },
    "/api/auth/get-session": null,
    "/api/auth/providers": { providers: [] },
    "/api/instance/settings/general": { censorUsernameInLogs: false },
    "/api/companies": [company],
    "/api/companies/c1/capabilities": { companyId: "c1", role: "owner", isInstanceAdmin: true, isLocalImplicit: true, grants: [], allowedActions: [], actions: {}, agentTurnPolicy: {} },
    "/api/companies/c1/members": { members: [], access: { currentUserRole: "owner", canManageMembers: true } },
    "/api/companies/c1/costs/quota-windows": [
      { provider: "anthropic", source: "fixture", ok: true, windows: [
        { label: "Claude 5-hour", usedPercent: 42, resetsAt: now, valueLabel: null, detail: null },
        { label: "Claude weekly", usedPercent: 30, resetsAt: now, valueLabel: null, detail: null },
      ] },
      { provider: "openai", source: "fixture", ok: true, windows: [
        { label: "Codex 5-hour", usedPercent: 68, resetsAt: now, valueLabel: null, detail: null },
        { label: "Codex Credits", usedPercent: null, resetsAt: null, valueLabel: "$12.50 remaining", detail: null },
      ] },
    ],
    "/api/companies/c1/costs/by-provider": costProviders,
    "/api/companies/c1/costs/finance-summary": { companyId: "c1", debitCents: 0, creditCents: 0, netCents: 0, estimatedDebitCents: 0, eventCount: 0 },
    "/api/companies/c1/costs/finance-by-biller": [],
    "/api/companies/c1/budgets/overview": { companyId: "c1", policies: [budgetPolicy], activeIncidents: [], pausedAgentCount: 0, pausedProjectCount: 0, pendingApprovalCount: 0 },
    "/api/companies/c1/dashboard": {
      companyId: "c1", agents: { active: 0, running: 0, paused: 0, error: 0 }, tasks: { open: 0, inProgress: 0, blocked: 0, done: 0 },
      costs: { monthSpendCents: 4000, monthBudgetCents: 10000, monthUtilizationPercent: 40 }, pendingApprovals: 0,
      budgets: { activeIncidents: 0, pendingApprovals: 0, pausedAgents: 0, pausedProjects: 0 },
    },
    "/api/companies/c1/dashboard/telemetry": telemetry,
    "/api/companies/c1/dashboard/dgate": {
      connected: true, source: "paperwork_internal", timestamp: now, available: true, stale: false, fetchedAt: now, error: null, reason: null,
      summary: { activeRuns: 0, queuedRuns: 0, activeAgents: 0, activeGates: 0 }, workers: [], gates: [], outcomes: {}, recentEvents: [], adapters: [],
      runHarness: null, snapshot: { ...dgateSnapshot, summary: { activeRuns: 0 }, gates: [], recentEvents: [], adapters: [], runHarness: null },
    },
    "/api/companies/c1/harness-rsi/diagnose": { companyId: "c1", windowHours: 24, report: harnessReport },
    "/api/companies/c1/harness-rsi/proposals": { companyId: "c1", windowHours: 24, result: { round: 1, totalRounds: 6, budget: 0, stallFlag: false, prunedComponents: [], proposals: [] } },
    "/api/companies/c1/harness-rsi/ledger": { companyId: "c1", entries: [] },
    "/api/companies/c1/live-runs": [],
    "/api/companies/c1/sidebar-badges": { inbox: 0, approvals: 0, failedRuns: 0, joinRequests: 0 },
    "/api/companies/c1/agents": [],
    "/api/companies/c1/missions": [],
    "/api/companies/c1/missions/human-operator-requests": [],
    "/api/companies/c1/operator-decisions": { data: [], page: { nextCursor: null } },
    "/api/companies/c1/issues": [],
    "/api/companies/c1/ops-console/queue": { items: [] },
    "/api/companies/c1/projects": [],
  }));
}

export async function installApiMocks(page, baseUrl) {
  const data = fixtures();
  await page.route(`${baseUrl}/api/**`, async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const hasFixture = request.method() === "GET" && data.has(pathname);
    if (!hasFixture) console.warn(`ui-gate fixture fallback: ${request.method()} ${pathname}`);
    const payload = hasFixture ? data.get(pathname) : {};
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
  });
  await page.routeWebSocket("**/api/companies/*/events/ws", () => {});
}
