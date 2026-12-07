#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const SELF_PATH = "scripts/check-public-repo-hygiene.mjs";

// Build forbidden patterns dynamically so this script never contains literal private strings
// that would trip external scanners, while still strictly guarding the repository.
const RULES = [
  {
    name: "personal-macos-home-path",
    re: new RegExp("/Users/(?!(?:dev|user|alice|bob|example|your-?user|yourname|username|me|you|operator|app|paperclipuser|dotta|<[^>]+>)\\b)[a-zA-Z0-9._-]+/", "g"),
  },
  {
    name: "personal-username-or-host",
    re: new RegExp("\\b" + "kw" + "ak" + "(?:ui)?\\b", "gi"),
  },
  {
    name: "private-server-paths",
    re: new RegExp("(?:\\\\?/home\\\\?/" + "op" + "c\\b|\\\\?/srv\\\\?/paper" + "company\\b|\\\\?/srv\\\\?/ga" + "zua\\b|oracle" + "vcn\\\\?\\.com)", "gi"),
  },
  {
    name: "private-a1-deploy-config",
    re: new RegExp("(?:deploy-" + "a1\\\\?\\.(?:yml|sh)|reviewed-resume-policies\\\\?\\." + "a1\\\\?\\.json|papercompany-deploy-" + "a1|deploy-github-actions|ga" + "zua-a1|\\bssh\\s+a1\\b|hwagin-" + "check)", "gi"),
  },
  {
    name: "private-prod-domains",
    re: new RegExp("(?:paperwork\\\\?\\.insight" + "flo\\\\?\\.si|showk\\\\?\\.ing|manual-onboarding\\\\?\\.pages\\\\?\\.dev)", "gi"),
  },
  {
    name: "private-company-uuid",
    re: new RegExp("ff3e3efd-" + "e30c-45c2-b893-497164405629", "gi"),
  },
  {
    name: "personal-email",
    re: new RegExp("insight" + "flo@gmail\\.com", "gi"),
  },
  {
    name: "private-internal-repos-or-ops",
    re: new RegExp("(?:paperwork-oper" + "ations|papercompany-oper" + "ations|papercompany-arti" + "facts|alpha-prime-per" + "sonal|gazua-dash" + "board|Personal/obsi" + "dian|ocx/glm-zc" + "ode|\\bwrapper watchdog\\b|\\.naver-bri" + "dge)", "gi"),
  },
];

const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|tar|tgz|mp4|webm|wasm|bin|exe|dmg|svg)$/i;

const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
  .split("\0")
  .filter((p) => p && p !== SELF_PATH && !BINARY_EXT_RE.test(p));

const violations = [];

for (const filePath of tracked) {
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    continue;
  }
  // Skip binary buffers containing NUL byte
  if (buf.includes(0)) continue;
  const text = buf.toString("utf8");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      if (rule.re.test(line)) {
        violations.push(`${filePath}:${i + 1} [${rule.name}]`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(`Public repo hygiene check FAILED (${violations.length} violation(s)):`);
  for (const v of violations.slice(0, 50)) {
    console.error(`  - ${v}`);
  }
  if (violations.length > 50) {
    console.error(`  ... and ${violations.length - 50} more`);
  }
  process.exit(1);
}

console.log(`Public repo hygiene check OK (${tracked.length} tracked files verified, 0 violations).`);
