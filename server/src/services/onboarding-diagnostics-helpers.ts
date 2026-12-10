export type OnboardingCheckLevel = "pass" | "warn" | "fail";

export interface RequestOriginComparison {
  expectedOrigin: string | null;
  detectedOrigin: string | null;
  matches: boolean;
}

export interface InviteStateRow {
  expiresAt: Date | string | null;
  revokedAt: Date | string | null;
  acceptedAt: Date | string | null;
}

export interface InviteStateSummary {
  active: number;
  expired: number;
  revoked: number;
  accepted: number;
}

export interface HumanJoinPreflightCheck {
  code: string;
  level: OnboardingCheckLevel;
  message: string;
  hint?: string;
}

function firstHeaderValue(headers: Record<string, unknown>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  const value = key ? headers[key] : undefined;
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

function parseHttpOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function cleanHostHeader(value: string | undefined): string | null {
  const host = value?.split(",")[0]?.trim();
  if (!host || /[\s\0@/?#\\]/.test(host)) return null;
  return host;
}

export function compareRequestOrigin(
  reqHeaders: Record<string, unknown>,
  publicBaseUrl: string | undefined,
): RequestOriginComparison {
  const expectedOrigin = parseHttpOrigin(publicBaseUrl?.trim());
  const rawProto = firstHeaderValue(reqHeaders, "x-forwarded-proto");
  let proto: "http" | "https" | null = "http";
  if (rawProto !== undefined) {
    const normalized = rawProto.trim().toLowerCase();
    proto = normalized === "http" || normalized === "https" ? normalized : null;
  }
  const host = cleanHostHeader(
    firstHeaderValue(reqHeaders, "x-forwarded-host") ?? firstHeaderValue(reqHeaders, "host"),
  );
  const detectedOrigin = proto && host ? parseHttpOrigin(`${proto}://${host}`) : null;
  return {
    expectedOrigin,
    detectedOrigin,
    matches: expectedOrigin !== null && detectedOrigin !== null && expectedOrigin === detectedOrigin,
  };
}

function timestamp(value: Date | string | null): number | null {
  if (value === null) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

export function summarizeInstanceInvites(rows: readonly InviteStateRow[], now = new Date()): InviteStateSummary {
  const summary: InviteStateSummary = { active: 0, expired: 0, revoked: 0, accepted: 0 };
  const nowMs = now.getTime();
  for (const row of rows) {
    if (timestamp(row.acceptedAt) !== null) summary.accepted += 1;
    else if (timestamp(row.revokedAt) !== null) summary.revoked += 1;
    else if ((timestamp(row.expiresAt) ?? Number.POSITIVE_INFINITY) <= nowMs) summary.expired += 1;
    else summary.active += 1;
  }
  return summary;
}

export function buildHumanJoinPreflightChecks(input: {
  deploymentMode: string;
  originCheck: RequestOriginComparison;
  hasEmailDelivery: boolean;
  hasSocialAuth: boolean;
}): HumanJoinPreflightCheck[] {
  const authenticated = input.deploymentMode === "authenticated";
  const httpsOrigin = input.originCheck.detectedOrigin ?? input.originCheck.expectedOrigin;
  const httpsOk = httpsOrigin?.startsWith("https:") === true;
  const checks: HumanJoinPreflightCheck[] = [
    {
      code: "https_transport",
      level: httpsOk ? "pass" : authenticated ? "fail" : "warn",
      message: httpsOk ? "HTTPS is active for human onboarding links" : "Human onboarding traffic is using plain HTTP",
      hint: httpsOk ? undefined : "Terminate TLS at the reverse proxy or use HTTPS before inviting people outside this machine.",
    },
  ];
  if (input.originCheck.matches) {
    checks.push({ code: "public_origin", level: "pass", message: "Request origin matches the configured public URL" });
  } else if (!input.originCheck.expectedOrigin && !authenticated) {
    checks.push({ code: "public_origin", level: "pass", message: "No public URL is configured; the local request origin is used" });
  } else {
    checks.push({
      code: "public_origin",
      level: authenticated ? "fail" : "warn",
      message: input.originCheck.expectedOrigin
        ? "Request origin does not match the configured public URL"
        : "No valid public URL is configured for human onboarding",
      hint: "Set PAPERWORK_PUBLIC_URL to the exact external origin and forward x-forwarded-proto/host consistently.",
    });
  }
  checks.push({
    code: "email_delivery",
    level: input.hasEmailDelivery ? "pass" : authenticated ? "warn" : "pass",
    message: input.hasEmailDelivery
      ? "SMTP password-reset delivery is configured"
      : "SMTP password-reset delivery is not configured",
    hint: input.hasEmailDelivery ? undefined : "Set PAPERWORK_SMTP_HOST and PAPERWORK_SMTP_FROM if email delivery is required.",
  });
  checks.push({
    code: "social_auth",
    level: "pass",
    message: input.hasSocialAuth ? "At least one social sign-in provider is configured" : "Social sign-in is optional and not configured",
  });
  return checks;
}
