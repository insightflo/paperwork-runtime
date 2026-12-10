import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaperclipConfig } from "../config/schema.js";
import { nodeVersionCheck } from "../checks/node-version-check.js";
import { adapterCliCheck } from "../checks/adapter-cli-check.js";
import { smtpConfigCheck } from "../checks/smtp-config-check.js";
import { publicUrlCheck } from "../checks/public-url-check.js";
import { portCheck } from "../checks/port-check.js";
import { isSensitiveEnvKey, maskEnvValue } from "../commands/env-mask.js";
import { formatOnboardDryRun, formatOnboardSummary } from "../commands/onboard-summary.js";
import { preflightCommand } from "../commands/quickstart-check.js";

const ORIGINAL_ENV = { ...process.env };
const RESET_ENV_KEYS = [
  "PORT",
  "PAPERWORK_PUBLIC_URL",
  "PAPERCLIP_PUBLIC_URL",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_BASE_URL",
  "PAPERWORK_SMTP_HOST",
  "PAPERWORK_SMTP_FROM",
  "PAPERWORK_SMTP_PORT",
  "PAPERWORK_SMTP_SECURE",
  "PAPERWORK_SMTP_USER",
  "PAPERWORK_SMTP_PASS",
  "PAPERCLIP_SMTP_HOST",
  "PAPERCLIP_SMTP_FROM",
  "PAPERCLIP_SMTP_PORT",
  "PAPERCLIP_SMTP_SECURE",
  "PAPERCLIP_SMTP_USER",
  "PAPERCLIP_SMTP_PASS",
] as const;

function configWithPort(port: number): PaperclipConfig {
  return { server: { port } } as PaperclipConfig;
}

async function runJsonPreflight(port = 34219): Promise<{ exitCode: number; report: any; output: string }> {
  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const exitCode = await preflightCommand({ json: true, port });
  expect(logSpy).toHaveBeenCalledTimes(1);
  const output = String(logSpy.mock.calls[0]?.[0] ?? "");
  return { exitCode, report: JSON.parse(output), output };
}

describe("CLI onboarding DX checks", () => {
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    for (const key of RESET_ENV_KEYS) delete process.env[key];
    process.env.PAPERWORK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "paperwork-preflight-"));
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("fails Node 20 and passes Node 24", () => {
    expect(nodeVersionCheck("20.19.0").status).toBe("fail");
    expect(nodeVersionCheck("24.22.1").status).toBe("pass");
  });

  it("passes when an adapter CLI is found and warns when none is found", () => {
    const found = adapterCliCheck({ probe: (binary) => binary === "claude" });
    expect(found.status).toBe("pass");
    expect(found.message).toContain("claude");

    const missing = adapterCliCheck({ probe: () => false });
    expect(missing.status).toBe("warn");
    expect(missing.repairHint).toContain("paperwork doctor");
  });

  it("passes configured SMTP and warns non-blockingly toward /get-started when unset", () => {
    const configured = smtpConfigCheck({
      PAPERWORK_SMTP_HOST: "smtp.example.com",
      PAPERWORK_SMTP_FROM: "ops@example.com",
    });
    expect(configured.status).toBe("pass");

    const unset = smtpConfigCheck({});
    expect(unset.status).toBe("warn");
    expect(unset.repairHint).toContain("/get-started");
  });

  it("validates public URLs and warns on origin mismatch", () => {
    expect(publicUrlCheck({ PAPERWORK_PUBLIC_URL: "https://paperwork.example.com" }).status).toBe("pass");
    expect(publicUrlCheck({ PAPERWORK_PUBLIC_URL: "not-a-url" }).status).toBe("fail");

    const mismatch = publicUrlCheck({
      PAPERWORK_PUBLIC_URL: "https://paperwork.example.com",
      BETTER_AUTH_URL: "https://auth.example.com",
    });
    expect(mismatch.status).toBe("warn");
    expect(mismatch.message).toContain("origins disagree");
  });

  it("suggests the next free PORT when the requested port is occupied", async () => {
    const result = await portCheck(configWithPort(34220), (candidate) => candidate === 34221);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("next available port is 34221");
    expect(result.repairHint).toContain("PORT=34221");
  });

  it("masks secrets and URL passwords by default while preserving non-sensitive values", () => {
    const secret = "test-secret-value";
    expect(isSensitiveEnvKey("BETTER_AUTH_SECRET")).toBe(true);
    expect(maskEnvValue("BETTER_AUTH_SECRET", secret)).toBe("********");
    expect(maskEnvValue("BETTER_AUTH_SECRET", secret, true)).toBe(secret);

    const databaseUrl = "postgres://user:db-password@db.example.com:5432/paperwork";
    expect(maskEnvValue("DATABASE_URL", databaseUrl)).toBe(
      "postgres://user:********@db.example.com:5432/paperwork",
    );
    expect(maskEnvValue("DATABASE_URL", databaseUrl, true)).toBe(databaseUrl);
    expect(maskEnvValue("PORT", "3100")).toBe("3100");
    expect(maskEnvValue("HOST", "127.0.0.1")).toBe("127.0.0.1");
    expect(maskEnvValue("NODE_ENV", "production")).toBe("production");
  });

  it("includes /get-started and doctor in onboard dry-run and completion summaries", () => {
    const config = {
      database: { mode: "embedded-postgres" },
      server: {
        deploymentMode: "local_trusted",
        exposure: "private",
        host: "127.0.0.1",
        port: 3100,
      },
    };
    const dryRun = formatOnboardDryRun(config, "/tmp/paperwork-config.json");
    expect(dryRun).toContain("/get-started");
    expect(dryRun).toContain("paperwork doctor");
    expect(dryRun).toContain("no files written");

    const summary = formatOnboardSummary({
      baseUrl: "http://127.0.0.1:3100",
      deploymentMode: "local_trusted",
      exposure: "private",
      configPath: "/tmp/paperwork-config.json",
    });
    expect(summary).toContain("http://127.0.0.1:3100/get-started");
    expect(summary).toContain("paperwork doctor");
  });

  it("prints a clean machine-readable preflight report", async () => {
    const { exitCode, report } = await runJsonPreflight();
    expect(exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.summary.failed).toBe(0);
    expect(report.checks).toHaveLength(6);
    expect(report.checks.map((check: any) => check.name)).toEqual([
      "Node.js runtime",
      "Host runtime",
      "Server port",
      "Adapter CLIs",
      "SMTP email delivery",
      "Public URL",
    ]);
    for (const check of report.checks) {
      expect(["pass", "warn", "fail"]).toContain(check.status);
      expect(typeof check.message).toBe("string");
    }
  });

  it("returns exit code 1 when any preflight check fails", async () => {
    process.env.PAPERWORK_PUBLIC_URL = "not-a-url";
    const { exitCode, report } = await runJsonPreflight();
    const publicUrl = report.checks.find((check: any) => check.name === "Public URL");
    expect(publicUrl.status).toBe("fail");
    expect(report.ok).toBe(false);
    expect(exitCode).toBe(1);
  });
});
