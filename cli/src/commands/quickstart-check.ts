import type { PaperclipConfig } from "../config/schema.js";
import { portCheck, type CheckResult } from "../checks/index.js";
import { nodeVersionCheck } from "../checks/node-version-check.js";
import { hostRuntimeCheck } from "../checks/host-runtime-check.js";
import { adapterCliCheck } from "../checks/adapter-cli-check.js";
import { smtpConfigCheck } from "../checks/smtp-config-check.js";
import { publicUrlCheck } from "../checks/public-url-check.js";

export type PreflightCommandOptions = {
  json?: boolean;
  port?: number;
};

export type PreflightReport = {
  ok: boolean;
  summary: {
    passed: number;
    warnings: number;
    failed: number;
  };
  checks: Array<{
    name: string;
    status: CheckResult["status"];
    message: string;
    repairHint?: string;
  }>;
};

const STATUS_ICON: Record<CheckResult["status"], string> = {
  pass: "✓",
  warn: "!",
  fail: "✗",
};

function parsePort(value: number | undefined): number | null {
  const envPort = Number(process.env.PORT);
  const fallback = Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 ? envPort : 3100;
  const candidate = value ?? fallback;
  return Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535 ? candidate : null;
}

async function serverPortCheck(port: number | null): Promise<CheckResult> {
  if (port === null) {
    return {
      name: "Server port",
      status: "fail",
      message: "Port must be an integer from 1 to 65535",
      canRepair: false,
      repairHint: "Pass --port <port> or set PORT to a valid TCP port",
    };
  }
  const config = { server: { port } } as PaperclipConfig;
  return portCheck(config);
}

export async function runPreflightChecks(port?: number): Promise<CheckResult[]> {
  return [
    nodeVersionCheck(),
    hostRuntimeCheck(),
    await serverPortCheck(parsePort(port)),
    adapterCliCheck(),
    smtpConfigCheck(),
    publicUrlCheck(),
  ];
}

function buildReport(results: CheckResult[]): PreflightReport {
  const passed = results.filter((result) => result.status === "pass").length;
  const warnings = results.filter((result) => result.status === "warn").length;
  const failed = results.filter((result) => result.status === "fail").length;
  return {
    ok: failed === 0,
    summary: { passed, warnings, failed },
    checks: results.map((result) => ({
      name: result.name,
      status: result.status,
      message: result.message,
      ...(result.repairHint ? { repairHint: result.repairHint } : {}),
    })),
  };
}

function printHumanReport(report: PreflightReport): void {
  for (const check of report.checks) {
    console.log(`${STATUS_ICON[check.status]} ${check.name}: ${check.message}`);
    if (check.status !== "pass" && check.repairHint) {
      console.log(`  hint: ${check.repairHint}`);
    }
  }
  const { passed, warnings, failed } = report.summary;
  console.log(`Preflight: ${passed} passed, ${warnings} warnings, ${failed} failed`);
}

export async function preflightCommand(opts: PreflightCommandOptions = {}): Promise<number> {
  const report = buildReport(await runPreflightChecks(opts.port));
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
  return report.summary.failed === 0 ? 0 : 1;
}
