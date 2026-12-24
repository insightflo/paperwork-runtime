#!/usr/bin/env node
/**
 * check-onboarding-isolation-gate.mjs (INST-GATE)
 * Blocks DB/schema, control-plane, global CSS, Wave 10A/10B overlap (--mode onboarding),
 * and code line-cap regressions (>1000L new/small or net >0L legacy >1000L).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const MAX_CODE_LINES = 1000;

const CORE_RULES = [
  {
    category: "DB/Schema",
    patterns: ["packages/db/src/migrations/**", "packages/db/src/schema/**", "packages/db/drizzle/**"],
  },
  {
    category: "Control Plane / Execution Engine",
    patterns: [
      "server/src/services/workflow/**", "server/src/services/heartbeat*", "server/src/services/missions/**",
      "server/src/services/operator-decision*", "server/src/services/execution-*", "server/src/services/agent-runtime*",
      "server/src/routes/workflows*", "server/src/routes/issues*", "server/src/routes/missions*",
      "server/src/routes/operator-decisions*", "server/src/routes/agents*",
    ],
  },
  { category: "Global CSS", patterns: ["ui/src/index.css"] },
];

const ONBOARDING_ONLY_RULES = [
  {
    category: "Wave 10A Exclusive",
    patterns: [
      "server/src/auth/**", "server/src/services/instance-settings*", "server/src/services/instance-email-auth*",
      "server/src/routes/instance-settings*", "server/src/app.ts", "server/src/index.ts",
      "packages/shared/src/types/instance.ts", "packages/shared/src/validators/instance.ts",
      "docs/api/authentication.md", "docs/ko/api/authentication.md",
      "ui/src/lib/queryKeys.ts", "ui/src/api/auth.ts", "ui/src/api/instanceSettings.ts",
      "ui/src/pages/Auth.tsx", "ui/src/pages/InstanceGeneralSettings.tsx", "ui/src/components/auth/**",
      "ui/src/components/settings/SocialAuthSettingsPanel.tsx", "ui/src/components/settings/EmailAuthSettingsPanel.tsx",
      "ui/src/components/settings/AuthSettingsTabContainer.tsx", "ui/src/components/onboarding/SetupStepGuidePanel.tsx",
      "ui/src/components/onboarding/SetupEmailSmtpCard.tsx", "ui/src/lib/workspace-setup-steps.ts",
      "server/src/__tests__/instance-email-auth.test.ts", "server/src/__tests__/auth-email-otp.test.ts",
      "server/src/__tests__/mutable-better-auth.test.ts", "ui/src/api/auth.test.ts",
      "ui/src/pages/Auth.*.test.tsx", "ui/src/pages/__tests__/AuthFormsChecklist.test.tsx",
      "ui/src/__tests__/ui-workspace-setup-hub.test.tsx", "ui/src/__tests__/ui-auth-email-otp.test.tsx",
      "ui/src/__tests__/ui-email-auth-settings.test.tsx",
    ],
  },
  {
    category: "Wave 10B Exclusive",
    patterns: [
      "server/src/middleware/auth.ts", "server/src/realtime/live-events-auth.ts", "server/src/routes/authz*.ts",
      "server/src/routes/access.ts", "server/src/routes/access-admin-users.ts", "server/src/routes/endpoint-bots.ts",
      "server/src/routes/workflow-replacement.ts", "server/src/routes/metrics.ts", "server/src/routes/secrets.ts",
      "server/src/routes/costs.ts", "server/src/services/access*.ts", "packages/shared/src/validators/access.ts",
      "docs/api/metrics-health.md", "docs/ko/api/metrics-health.md", "ui/src/App.tsx",
      "ui/src/context/CompanyContext.tsx", "ui/src/api/access.ts", "ui/src/pages/InviteLanding.tsx",
      "ui/src/pages/OrgChart.tsx", "ui/src/pages/CompanySettings.tsx", "ui/src/pages/Agents.tsx",
      "ui/src/pages/Approvals.tsx", "ui/src/pages/Costs.tsx", "ui/src/pages/AgentDetail.tsx",
      "ui/src/pages/Workflows.tsx", "ui/src/pages/InstanceUsers.tsx", "ui/src/components/access-settings/**",
      "ui/src/components/access-settings/MyPermissionsCard.tsx", "ui/src/components/auth/AccessRouteGuards.tsx",
      "ui/src/components/org/OrgHumanMembersPanel.tsx", "ui/src/components/InstanceSidebar.tsx",
      "ui/src/components/LayoutChrome.tsx", "ui/src/components/Sidebar.tsx", "ui/src/components/SidebarAgents.tsx",
      "ui/src/components/MobileBottomNav.tsx", "ui/src/components/CommandPalette.tsx",
      "ui/src/components/BreadcrumbBar.tsx", "server/src/__tests__/rbac-*.test.ts",
      "server/src/__tests__/runtime-db-metrics.test.ts", "server/src/__tests__/runtime-http-metrics-scrape.test.ts",
      "server/src/__tests__/secrets-routes.test.ts", "server/src/__tests__/p111-phase*.test.ts",
      "ui/src/__tests__/ui-rbac-level-a.test.tsx",
    ],
  },
];

export function compileGlob(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i += 1;
    } else if (pattern[i] === "*") {
      out += i === pattern.length - 1 ? ".*" : "[^/]*";
    } else {
      out += pattern[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${out}$`);
}

const compileRules = (rules) =>
  rules.map((r) => ({ category: r.category, matchers: r.patterns.map((p) => ({ pattern: p, re: compileGlob(p) })) }));
const COMPILED_CORE = compileRules(CORE_RULES);
const COMPILED_ONBOARDING = compileRules([...CORE_RULES, ...ONBOARDING_ONLY_RULES]);

export function countLines(text) {
  return text == null || text === "" ? 0 : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

export function isCodeFile(filePath) {
  return CODE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function matchForbiddenPath(filePath, mode = "onboarding") {
  const normalized = filePath.replace(/\\/g, "/");
  for (const set of mode === "core" ? COMPILED_CORE : COMPILED_ONBOARDING) {
    for (const { pattern, re } of set.matchers) {
      if (re.test(normalized)) return { category: set.category, pattern };
    }
  }
  return null;
}

export function evaluateChanges(entries, mode = "onboarding") {
  const violations = [];
  for (const entry of entries) {
    const filePath = entry.path.replace(/\\/g, "/");
    const forbidden = matchForbiddenPath(filePath, mode);
    if (forbidden) {
      violations.push({ path: filePath, kind: "forbidden-path", category: forbidden.category, detail: `matched ${forbidden.pattern}` });
    }
    if (entry.currentLines == null || !isCodeFile(filePath)) continue;
    if (entry.baseLines == null || entry.baseLines <= MAX_CODE_LINES) {
      if (entry.currentLines > MAX_CODE_LINES) {
        violations.push({ path: filePath, kind: "line-cap", category: "Code Line Cap", detail: `${entry.currentLines}L > ${MAX_CODE_LINES}L cap` });
      }
    } else if (entry.currentLines > entry.baseLines) {
      violations.push({
        path: filePath,
        kind: "legacy-growth",
        category: "Legacy Line Cap",
        detail: `legacy file grew ${entry.baseLines}L -> ${entry.currentLines}L (delta +${entry.currentLines - entry.baseLines})`,
      });
    }
  }
  return violations;
}

function gitText(repoDir, args, allowFail = false) {
  try {
    return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")} failed in ${repoDir}: ${err.message}`);
  }
}

function collectRepoEntries(repoDir, baseRef) {
  const sources = [
    gitText(repoDir, ["diff", "--name-only", `${baseRef}...HEAD`]).trim(),
    gitText(repoDir, ["diff", "--name-only"]).trim(),
    gitText(repoDir, ["diff", "--name-only", "--cached"]).trim(),
    gitText(repoDir, ["ls-files", "--others", "--exclude-standard"]).trim(),
  ];
  const paths = [...new Set(sources.flatMap((s) => (s ? s.split("\n") : [])))].map((p) => p.trim()).filter(Boolean).sort();
  const mergeBase = (gitText(repoDir, ["merge-base", baseRef, "HEAD"], true) || baseRef).trim();

  return paths.map((filePath) => {
    const absPath = resolve(repoDir, filePath);
    const currentLines = existsSync(absPath) ? countLines(readFileSync(absPath, "utf8")) : null;
    const baseText = isCodeFile(filePath) ? gitText(repoDir, ["show", `${mergeBase}:${filePath}`], true) : null;
    return { path: filePath, currentLines, baseLines: baseText == null ? null : countLines(baseText) };
  });
}

function parseArgs(argv) {
  const opts = { base: "origin/main", repo: process.cwd(), mode: "onboarding", selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (arg === "--repo" && argv[i + 1]) opts.repo = resolve(argv[++i]);
    else if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  if (opts.mode !== "core" && opts.mode !== "onboarding") {
    throw new Error(`Invalid --mode "${opts.mode}". Expected "core" or "onboarding".`);
  }
  return opts;
}

export function runSelfTest({ log = console.log, error = console.error } = {}) {
  const cases = [
    ["blocks DB migration & schema", [
      { path: "packages/db/src/migrations/0099_x.sql", currentLines: 10, baseLines: null },
      { path: "packages/db/src/schema/foo.ts", currentLines: 20, baseLines: 15 },
    ], "onboarding", true],
    ["blocks workflow/heartbeat control-plane", [
      { path: "server/src/services/workflow/run.ts", currentLines: 50, baseLines: 50 },
      { path: "server/src/services/heartbeat-finalization/x.ts", currentLines: 40, baseLines: 40 },
    ], "onboarding", true],
    ["blocks Wave 10A Auth.tsx & queryKeys.ts", [
      { path: "ui/src/pages/Auth.tsx", currentLines: 120, baseLines: 120 },
      { path: "ui/src/lib/queryKeys.ts", currentLines: 90, baseLines: 90 },
    ], "onboarding", true],
    ["blocks Wave 10B access.ts, metrics-health.md, AccessRouteGuards.tsx & MyPermissionsCard.tsx", [
      { path: "ui/src/api/access.ts", currentLines: 40, baseLines: 40 },
      { path: "docs/api/metrics-health.md", currentLines: 60, baseLines: 60 },
      { path: "ui/src/components/auth/AccessRouteGuards.tsx", currentLines: 80, baseLines: 80 },
      { path: "ui/src/components/access-settings/MyPermissionsCard.tsx", currentLines: 80, baseLines: 80 },
    ], "onboarding", true],
    ["blocks ui/src/index.css", [{ path: "ui/src/index.css", currentLines: 100, baseLines: 100 }], "core", true],
    ["blocks new .ts >1000L & legacy .tsx growth", [
      { path: "cli/src/checks/oversize.ts", currentLines: 1001, baseLines: null },
      { path: "ui/src/components/OnboardingWizard.tsx", currentLines: 1451, baseLines: 1450 },
    ], "onboarding", true],
    ["allows new code at exactly 1000L", [
      { path: "cli/src/checks/at-limit.ts", currentLines: 1000, baseLines: null },
    ], "onboarding", false],
    ["allows .md/.json/.yml/.sh over 1000L", [
      { path: "docs/start/troubleshooting.md", currentLines: 1420, baseLines: null },
      { path: "docs/docs.json", currentLines: 1380, baseLines: 1360 },
      { path: "docker-compose.yml", currentLines: 1320, baseLines: 1310 },
      { path: "scripts/clean-onboard-git.sh", currentLines: 1310, baseLines: 20 },
    ], "onboarding", false],
    ["allows clean Batch A & Batch B onboarding files", [
      { path: "scripts/quickstart-preflight.mjs", currentLines: 160, baseLines: null },
      { path: "server/src/routes/onboarding-preflight.ts", currentLines: 120, baseLines: null },
      { path: "server/src/routes/health.ts", currentLines: 90, baseLines: 80 },
      { path: "ui/src/components/OnboardingWizard.tsx", currentLines: 440, baseLines: 450 },
      { path: "ui/src/pages/GetStarted.tsx", currentLines: 240, baseLines: 230 },
      { path: "ui/src/pages/workflows/workflow-definitions-table.tsx", currentLines: 190, baseLines: 200 },
    ], "onboarding", false],
  ];

  let failed = 0;
  for (const [label, entries, mode, expectViolation] of cases) {
    const violations = evaluateChanges(entries, mode);
    const ok = expectViolation ? violations.length === entries.length : violations.length === 0;
    if (!ok) {
      failed += 1;
      error(`  ✗ ${label} — expected violation=${expectViolation}, got ${violations.length}/${entries.length}`);
    } else {
      log(`  ✓ ${label}`);
    }
  }
  if (failed > 0) {
    error(`\nSelf-test FAILED (${failed} case(s)).`);
    return 1;
  }
  log("\nSelf-test PASSED: all isolation & line-cap checks verified.");
  return 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selfTest) process.exit(runSelfTest());
  const entries = collectRepoEntries(opts.repo, opts.base);
  const violations = evaluateChanges(entries, opts.mode);
  if (violations.length > 0) {
    console.error(`ERROR: onboarding isolation gate FAILED (${violations.length} violation(s), mode=${opts.mode}):\n`);
    for (const v of violations) console.error(`  [${v.category}] ${v.path} — ${v.detail}`);
    process.exit(1);
  }
  console.log(`  ✓  Onboarding isolation gate OK (${entries.length} changed file(s), mode=${opts.mode}, base=${opts.base}).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
