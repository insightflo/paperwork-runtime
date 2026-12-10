import type { CheckResult } from "./index.js";

type PublicUrlEnv = Readonly<Record<string, string | undefined>>;

export interface PublicUrlCheckConfig {
  server?: { publicUrl?: string; deploymentMode?: string; exposure?: string };
  auth?: { publicBaseUrl?: string };
}

type UrlCandidate = { label: string; value: string };

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function canonicalPublicUrl(env: PublicUrlEnv, config?: PublicUrlCheckConfig): UrlCandidate | null {
  const paperwork = nonEmpty(env.PAPERWORK_PUBLIC_URL);
  if (paperwork) return { label: "PAPERWORK_PUBLIC_URL", value: paperwork };
  const paperclip = nonEmpty(env.PAPERCLIP_PUBLIC_URL);
  if (paperclip) return { label: "PAPERCLIP_PUBLIC_URL", value: paperclip };
  const configured = nonEmpty(config?.server?.publicUrl);
  if (configured) return { label: "config.server.publicUrl", value: configured };
  const authConfigured = nonEmpty(config?.auth?.publicBaseUrl);
  if (authConfigured) return { label: "config.auth.publicBaseUrl", value: authConfigured };
  return null;
}

function parseHttpUrl(candidate: UrlCandidate): { url?: URL; error?: string } {
  try {
    const url = new URL(candidate.value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { error: `${candidate.label} must use http:// or https://` };
    }
    return { url };
  } catch {
    return { error: `${candidate.label} is not a valid URL` };
  }
}

function isLocalhost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized.endsWith(".localhost") || normalized === "::1" || normalized.startsWith("127.");
}

function deploymentMode(env: PublicUrlEnv, config?: PublicUrlCheckConfig): string {
  return config?.server?.deploymentMode ?? nonEmpty(env.PAPERWORK_DEPLOYMENT_MODE) ?? nonEmpty(env.PAPERCLIP_DEPLOYMENT_MODE) ?? "local_trusted";
}

export function publicUrlCheck(env: PublicUrlEnv = process.env, config?: PublicUrlCheckConfig): CheckResult {
  const canonical = canonicalPublicUrl(env, config);
  const betterAuthValue = nonEmpty(env.BETTER_AUTH_URL);
  const betterAuth = betterAuthValue ? { label: "BETTER_AUTH_URL", value: betterAuthValue } : null;
  const authenticated = deploymentMode(env, config) === "authenticated";

  if (!canonical && !betterAuth) {
    if (authenticated) {
      return {
        name: "Public URL",
        status: "warn",
        message: "No public URL is configured for authenticated mode",
        canRepair: false,
        repairHint: "Set PAPERWORK_PUBLIC_URL to the externally reachable http:// or https:// origin.",
      };
    }
    return { name: "Public URL", status: "pass", message: "No public URL configured; local auto-detection will be used" };
  }

  const entries = [canonical, betterAuth].filter((entry): entry is UrlCandidate => Boolean(entry));
  const parsed = entries.map((entry) => ({ entry, ...parseHttpUrl(entry) }));
  const errors = parsed.flatMap((item) => (item.error ? [item.error] : []));
  if (errors.length > 0) {
    return {
      name: "Public URL",
      status: "fail",
      message: `Invalid public URL configuration: ${errors.join("; ")}`,
      canRepair: false,
      repairHint: "Set PAPERWORK_PUBLIC_URL or BETTER_AUTH_URL to a valid http:// or https:// URL.",
    };
  }

  const valid = parsed.flatMap((item) => (item.url ? [{ entry: item.entry, url: item.url }] : []));
  const warnings: string[] = [];
  const canonicalParsed = valid.find((item) => item.entry.label === canonical?.label);
  const betterAuthParsed = valid.find((item) => item.entry.label === "BETTER_AUTH_URL");
  if (canonicalParsed && betterAuthParsed && canonicalParsed.url.origin !== betterAuthParsed.url.origin) {
    warnings.push(`${canonicalParsed.entry.label} and BETTER_AUTH_URL origins disagree`);
  }
  for (const item of valid) {
    if (authenticated && item.url.protocol === "http:" && !isLocalhost(item.url.hostname)) {
      warnings.push(`${item.entry.label} uses plain http:// on a non-localhost host`);
    }
  }

  if (warnings.length > 0) {
    return {
      name: "Public URL",
      status: "warn",
      message: `Public URL configuration needs attention: ${warnings.join("; ")}`,
      canRepair: false,
      repairHint:
        "Prefer one canonical public origin in PAPERWORK_PUBLIC_URL, make BETTER_AUTH_URL match it, " +
        "and use https:// for authenticated non-localhost deployments.",
    };
  }

  return {
    name: "Public URL",
    status: "pass",
    message: `Public URL configuration is valid (${valid.map((item) => `${item.entry.label}=${item.url.origin}`).join(", ")})`,
  };
}
