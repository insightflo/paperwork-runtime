import type { CheckResult } from "./index.js";

type SmtpEnv = Readonly<Record<string, string | undefined>>;

export const SMTP_CONFIGURE_HINT =
  "SMTP can be configured in-app via /get-started or /instance/settings/general?tab=auth " +
  "(or via PAPERWORK_SMTP_* env vars) to enable password reset & email OTP login.";

function envValue(env: SmtpEnv, key: string): string {
  const primary = env[key]?.trim();
  if (primary) return primary;
  const legacyKey = key.startsWith("PAPERWORK_") ? `PAPERCLIP_${key.slice("PAPERWORK_".length)}` : key;
  return env[legacyKey]?.trim() ?? "";
}

function parseSecure(raw: string): { secure: boolean; valid: boolean } {
  if (!raw) return { secure: false, valid: true };
  const normalized = raw.toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return { secure: true, valid: true };
  if (["0", "false", "no", "off"].includes(normalized)) return { secure: false, valid: true };
  return { secure: false, valid: false };
}

function parsePort(raw: string, secure: boolean): number | null {
  if (!raw) return secure ? 465 : 587;
  if (!/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}

function validFromAddress(value: string): boolean {
  if (/[\r\n\0]/.test(value)) return false;
  const address = (/<([^<>]+)>/.exec(value)?.[1] ?? value).trim();
  return /^[^\s@<>]+@[^\s@<>]+$/.test(address);
}

export function smtpConfigCheck(env: SmtpEnv = process.env): CheckResult {
  const host = envValue(env, "PAPERWORK_SMTP_HOST");
  const from = envValue(env, "PAPERWORK_SMTP_FROM");
  const portRaw = envValue(env, "PAPERWORK_SMTP_PORT");
  const secureRaw = envValue(env, "PAPERWORK_SMTP_SECURE");
  const user = envValue(env, "PAPERWORK_SMTP_USER");
  const pass = envValue(env, "PAPERWORK_SMTP_PASS");
  const anyConfigured = [host, from, portRaw, secureRaw, user, pass].some(Boolean);

  if (!anyConfigured) {
    return {
      name: "SMTP email delivery",
      status: "warn",
      message: "SMTP is not configured; password reset and email OTP login emails will not be delivered",
      canRepair: false,
      repairHint: SMTP_CONFIGURE_HINT,
    };
  }

  const { secure, valid: secureValid } = parseSecure(secureRaw);
  const port = parsePort(portRaw, secure);
  const issues: string[] = [];
  if (!host) issues.push("missing SMTP host");
  if (host && /[\s\0]/.test(host)) issues.push("SMTP host contains whitespace");
  if (!from) issues.push("missing SMTP from address");
  if (from && !validFromAddress(from)) issues.push("SMTP from address is invalid");
  if (!secureValid) issues.push("PAPERWORK_SMTP_SECURE must be true or false");
  if (port === null) issues.push("SMTP port must be an integer from 1 to 65535");
  if (Boolean(user) !== Boolean(pass)) issues.push("SMTP auth requires both user and password");

  if (issues.length > 0) {
    return {
      name: "SMTP email delivery",
      status: "warn",
      message: `SMTP is not ready: ${issues.join("; ")}`,
      canRepair: false,
      repairHint: `Fix the partial SMTP configuration without exposing secrets. ${SMTP_CONFIGURE_HINT}`,
    };
  }

  return {
    name: "SMTP email delivery",
    status: "pass",
    message: `SMTP is configured via ${host}:${port} (from ${from})`,
  };
}
