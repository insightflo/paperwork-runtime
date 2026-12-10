import * as p from "@clack/prompts";
import pc from "picocolors";
import type { PaperclipConfig } from "../config/schema.js";
import { readConfig, resolveConfigPath } from "../config/store.js";
import {
  agentJwtSecretCheck,
  configCheck,
  databaseCheck,
  deploymentAuthCheck,
  llmCheck,
  logCheck,
  portCheck,
  secretsCheck,
  storageCheck,
  type CheckResult,
} from "../checks/index.js";
import { hostRuntimeCheck } from "../checks/host-runtime-check.js";
import { adapterCliCheck } from "../checks/adapter-cli-check.js";
import { publicUrlCheck } from "../checks/public-url-check.js";
import { smtpConfigCheck } from "../checks/smtp-config-check.js";
import { loadPaperclipEnvFile } from "../config/env.js";
import { printPaperclipCliBanner } from "../utils/banner.js";

const STATUS_ICON = {
  pass: pc.green("✓"),
  warn: pc.yellow("!"),
  fail: pc.red("✗"),
} as const;

type DoctorCheckResult = CheckResult & { advisory?: boolean };

function asAdvisory(result: CheckResult): DoctorCheckResult {
  return { ...result, advisory: true };
}

export interface DoctorJsonReport {
  ok: boolean;
  checks: Array<{
    name: string;
    status: CheckResult["status"];
    message: string;
    canRepair: boolean;
    repairHint?: string;
  }>;
  remediationHints: Array<{
    check: string;
    status: "warn" | "fail";
    hint: string;
  }>;
}

export async function doctor(opts: {
  config?: string;
  repair?: boolean;
  yes?: boolean;
  json?: boolean;
}): Promise<{ passed: number; warned: number; failed: number }> {
  const jsonMode = Boolean(opts.json);
  if (!jsonMode) {
    printPaperclipCliBanner();
    p.intro(pc.bgCyan(pc.black(" paperwork doctor ")));
  }

  const configPath = resolveConfigPath(opts.config);
  loadPaperclipEnvFile(configPath);
  const results: DoctorCheckResult[] = [];

  // 0. Host runtime check (Node >=24, pnpm >=9.15, writable data dir, disk)
  const hostResult = hostRuntimeCheck(configPath);
  results.push(hostResult);
  if (!jsonMode) printResult(hostResult);

  // 1. Config check (must pass before others)
  const cfgResult = configCheck(opts.config);
  results.push(cfgResult);
  if (!jsonMode) printResult(cfgResult);

  if (cfgResult.status === "fail") {
    return finishDoctor(results, jsonMode);
  }

  let config: PaperclipConfig;
  try {
    config = readConfig(opts.config)!;
  } catch (err) {
    const readResult: CheckResult = {
      name: "Config file",
      status: "fail",
      message: `Could not read config: ${err instanceof Error ? err.message : String(err)}`,
      canRepair: false,
      repairHint: "Run `paperwork configure --section database` or `paperwork onboard`",
    };
    results.push(readResult);
    if (!jsonMode) printResult(readResult);
    return finishDoctor(results, jsonMode);
  }

  // 2. Deployment/auth mode check
  const deploymentAuthResult = deploymentAuthCheck(config);
  results.push(deploymentAuthResult);
  if (!jsonMode) printResult(deploymentAuthResult);

  // 3. Agent JWT check
  results.push(
    await runRepairableCheck({
      run: () => agentJwtSecretCheck(opts.config),
      configPath,
      opts,
    }),
  );

  // 4. Secrets adapter check
  results.push(
    await runRepairableCheck({
      run: () => secretsCheck(config, configPath),
      configPath,
      opts,
    }),
  );

  // 5. Storage check
  results.push(
    await runRepairableCheck({
      run: () => storageCheck(config, configPath),
      configPath,
      opts,
    }),
  );

  // 6. Database check
  results.push(
    await runRepairableCheck({
      run: () => databaseCheck(config, configPath),
      configPath,
      opts,
    }),
  );

  // 7. LLM check
  const llmResult = await llmCheck(config);
  results.push(llmResult);
  if (!jsonMode) printResult(llmResult);

  // 8. Log directory check
  results.push(
    await runRepairableCheck({
      run: () => logCheck(config, configPath),
      configPath,
      opts,
    }),
  );

  // 9. Port check
  const portResult = await portCheck(config);
  results.push(portResult);
  if (!jsonMode) printResult(portResult);

  // 10. Adapter CLI, SMTP, and public URL readiness (non-blocking diagnostics)
  for (const result of [adapterCliCheck(), smtpConfigCheck()].map(asAdvisory)) {
    results.push(result);
    if (!jsonMode) printResult(result);
  }
  const publicUrlResult = publicUrlCheck(process.env, config);
  results.push(publicUrlResult);
  if (!jsonMode) printResult(publicUrlResult);

  // Summary
  return finishDoctor(results, jsonMode);
}

function printResult(result: CheckResult): void {
  const icon = STATUS_ICON[result.status];
  p.log.message(`${icon} ${pc.bold(result.name)}: ${result.message}`);
  if (result.status !== "pass" && result.repairHint) {
    p.log.message(`  ${pc.dim(result.repairHint)}`);
  }
}

async function maybeRepair(
  result: CheckResult,
  opts: { repair?: boolean; yes?: boolean; json?: boolean },
): Promise<boolean> {
  if (result.status === "pass" || !result.canRepair || !result.repair) return false;
  if (!opts.repair) return false;

  let shouldRepair = Boolean(opts.yes);
  if (!shouldRepair) {
    if (opts.json) return false;
    const answer = await p.confirm({
      message: `Repair "${result.name}"?`,
      initialValue: true,
    });
    if (p.isCancel(answer)) return false;
    shouldRepair = answer;
  }

  if (shouldRepair) {
    try {
      await result.repair();
      if (!opts.json) p.log.success(`Repaired: ${result.name}`);
      return true;
    } catch (err) {
      if (!opts.json) {
        p.log.error(`Repair failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return false;
}

async function runRepairableCheck(input: {
  run: () => CheckResult | Promise<CheckResult>;
  configPath: string;
  opts: { repair?: boolean; yes?: boolean; json?: boolean };
}): Promise<CheckResult> {
  let result = await input.run();
  if (!input.opts.json) printResult(result);

  const repaired = await maybeRepair(result, input.opts);
  if (!repaired) return result;

  // Repairs may create/update the adjacent .env file or other local resources.
  loadPaperclipEnvFile(input.configPath);
  result = await input.run();
  if (!input.opts.json) printResult(result);
  return result;
}

function finishDoctor(
  results: DoctorCheckResult[],
  jsonMode: boolean,
): { passed: number; warned: number; failed: number } {
  const passed = results.filter((r) => r.status === "pass").length;
  const warned = results.filter((r) => r.status === "warn" && !r.advisory).length;
  const failed = results.filter((r) => r.status === "fail").length;

  if (jsonMode) {
    const report: DoctorJsonReport = {
      ok: failed === 0,
      checks: results.map((r) => ({
        name: r.name,
        status: r.status,
        message: r.message,
        canRepair: Boolean(r.canRepair),
        ...(r.repairHint ? { repairHint: r.repairHint } : {}),
      })),
      remediationHints: results
        .filter((r): r is CheckResult & { status: "warn" | "fail"; repairHint: string } =>
          r.status !== "pass" && Boolean(r.repairHint),
        )
        .map((r) => ({ check: r.name, status: r.status, hint: r.repairHint })),
    };
    console.log(JSON.stringify(report, null, 2));
    return { passed, warned, failed };
  }

  return printSummary(results, { passed, warned, failed });
}

function printSummary(
  results: DoctorCheckResult[],
  counts: { passed: number; warned: number; failed: number },
): { passed: number; warned: number; failed: number } {
  const { passed, warned, failed } = counts;
  const advisoryWarnings = results.filter((r) => r.status === "warn" && r.advisory).length;

  const parts: string[] = [];
  parts.push(pc.green(`${passed} passed`));
  if (warned) parts.push(pc.yellow(`${warned} warnings`));
  if (failed) parts.push(pc.red(`${failed} failed`));
  if (advisoryWarnings) parts.push(pc.cyan(`${advisoryWarnings} optional setup notices`));

  p.note(parts.join(", "), "Summary");

  if (failed > 0) {
    p.outro(pc.red("Some checks failed. Fix the issues above and re-run doctor."));
  } else if (warned > 0) {
    p.outro(pc.yellow("All critical checks passed with some warnings."));
  } else if (advisoryWarnings > 0) {
    p.outro(pc.yellow("All critical checks passed with optional setup notices."));
  } else {
    p.outro(pc.green("All checks passed!"));
  }

  return { passed, warned, failed };
}
