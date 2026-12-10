#!/usr/bin/env node
/**
 * quickstart-preflight.mjs — Zero-side-effect local quickstart preflight validator.
 * Checks Node >=24, pnpm >=9.15, ports 3100/3200, .env embedded-PG trap, and optional --docker.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE_MAJOR = 24;
const MIN_PNPM = { major: 9, minor: 15 };

function parseArgs(argv) {
  const opts = { json: false, docker: false, cwd: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--docker") opts.docker = true;
    else if (arg === "--cwd" && argv[i + 1]) opts.cwd = resolve(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function checkNode() {
  const ver = process.versions.node;
  const major = Number.parseInt(ver.split(".")[0] || "0", 10);
  return major >= MIN_NODE_MAJOR
    ? { id: "node", name: "Node.js", status: "PASS", message: `v${ver} (>=${MIN_NODE_MAJOR}.x)` }
    : {
        id: "node", name: "Node.js", status: "FAIL",
        message: `v${ver} detected; Node.js >=${MIN_NODE_MAJOR}.x required`,
        hint: `Run 'nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}'`,
      };
}

function checkPnpm() {
  const res = spawnSync("pnpm", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  if (res.error || res.status !== 0) {
    return {
      id: "pnpm", name: "pnpm", status: "FAIL", message: "pnpm not found in PATH",
      hint: "Install pnpm >=9.15 via `corepack enable && corepack prepare pnpm@9.15.4 --activate`",
    };
  }
  const ver = res.stdout.trim();
  const m = /^(\d+)\.(\d+)/.exec(ver);
  const ok = m && (Number(m[1]) > MIN_PNPM.major || (Number(m[1]) === MIN_PNPM.major && Number(m[2]) >= MIN_PNPM.minor));
  return ok
    ? { id: "pnpm", name: "pnpm", status: "PASS", message: `v${ver} (>=${MIN_PNPM.major}.${MIN_PNPM.minor})` }
    : {
        id: "pnpm", name: "pnpm", status: "FAIL",
        message: `v${ver} detected; pnpm >=${MIN_PNPM.major}.${MIN_PNPM.minor} required`,
        hint: "Upgrade via `corepack prepare pnpm@9.15.4 --activate`",
      };
}

function probePort(port) {
  return new Promise((resolveProbe) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err) => resolveProbe({ free: false, code: err.code || "BUSY" }));
    server.listen({ port, host: "127.0.0.1" }, () => server.close(() => resolveProbe({ free: true })));
  });
}

async function checkPortAvailability(port, label) {
  const res = await probePort(port);
  return res.free
    ? { id: `port-${port}`, name: `Port ${port}`, status: "PASS", message: `127.0.0.1:${port} available (${label})` }
    : {
        id: `port-${port}`, name: `Port ${port}`, status: "WARN",
        message: `Port ${port} is in use (${res.code})`,
        hint: `Inspect with 'lsof -i :${port}' or override via PORT=${port + 1}`,
      };
}

function checkEnvTrap(cwd) {
  const envPath = resolve(cwd, ".env");
  if (!existsSync(envPath)) {
    return { id: "env-trap", name: ".env DB trap", status: "PASS", message: "No local .env overriding embedded Postgres" };
  }
  const dbLine = readFileSync(envPath, "utf8").split(/\r?\n/).find((l) => /^\s*DATABASE_URL\s*=\s*\S+/.test(l));
  return !dbLine
    ? { id: "env-trap", name: ".env DB trap", status: "PASS", message: ".env leaves DATABASE_URL unset (embedded PG safe)" }
    : {
        id: "env-trap", name: ".env DB trap", status: "WARN",
        message: ".env defines DATABASE_URL — local `pnpm dev` will bypass embedded PGlite",
        hint: "Unset/comment DATABASE_URL in .env for zero-setup embedded Postgres, or ensure external Postgres is running",
      };
}

function checkDocker() {
  const info = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
  });
  if (info.error || info.status !== 0) {
    return {
      id: "docker", name: "Docker daemon", status: "FAIL",
      message: "Docker daemon unreachable or docker CLI not installed",
      hint: "Start Docker Desktop / daemon, then re-run with --docker",
    };
  }
  const compose = spawnSync("docker", ["compose", "version", "--short"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  });
  const composeVer = compose.status === 0 ? compose.stdout.trim() : "unavailable";
  return { id: "docker", name: "Docker daemon", status: "PASS", message: `Engine ${info.stdout.trim()} (compose ${composeVer})` };
}

function printTable(checks, counts) {
  console.log("Paperwork Quickstart Preflight\n" + "-".repeat(62));
  for (const c of checks) {
    console.log(`[${c.status.padEnd(4)}] ${c.name.padEnd(14)} ${c.message}`);
    if (c.hint) console.log(`       Hint: ${c.hint}`);
  }
  console.log("-".repeat(62));
  console.log(`Summary: ${counts.pass} PASS, ${counts.warn} WARN, ${counts.fail} FAIL`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const checks = [
    checkNode(),
    checkPnpm(),
    await checkPortAvailability(3100, "default server"),
    await checkPortAvailability(3200, "legacy/alt port"),
    checkEnvTrap(opts.cwd),
    ...(opts.docker ? [checkDocker()] : []),
  ];
  const counts = {
    pass: checks.filter((c) => c.status === "PASS").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
  };
  if (opts.json) console.log(JSON.stringify({ ok: counts.fail === 0, counts, checks }, null, 2));
  else printTable(checks, counts);
  process.exit(counts.fail === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
