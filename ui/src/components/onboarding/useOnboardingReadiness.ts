import { useQuery } from "@tanstack/react-query";

export const ONBOARDING_READINESS_QUERY_KEY = ["onboarding", "readiness"] as const;

export interface OnboardingReadinessAdapterStatus {
  registered: boolean;
  envReady: boolean;
  hint?: string;
}

export interface OnboardingReadinessInviteSummary {
  active: number;
  expired: number;
  revoked: number;
  accepted: number;
}

export interface OnboardingReadinessCheck {
  code: string;
  level: "pass" | "warn" | "fail";
  message: string;
  hint?: string;
}

export interface OnboardingReadinessSnapshot {
  ok: boolean;
  httpsOk?: boolean;
  originMismatch?: boolean;
  hasEmailDelivery?: boolean;
  hasSocialAuth?: boolean;
  adapters?: Record<string, OnboardingReadinessAdapterStatus>;
  inviteSummary?: OnboardingReadinessInviteSummary;
  checks?: OnboardingReadinessCheck[];
}

export interface UseOnboardingReadinessResult {
  readiness: OnboardingReadinessSnapshot | null;
  isLoading: boolean;
  unavailable: boolean;
  refetch?: () => Promise<unknown>;
}

export async function fetchOnboardingReadiness(
  fetchImpl: typeof fetch | undefined = typeof fetch === "function" ? fetch : undefined,
): Promise<OnboardingReadinessSnapshot | null> {
  if (!fetchImpl) return null;
  try {
    const res = await fetchImpl("/api/health/onboarding-readiness", {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!payload || typeof payload !== "object" || typeof (payload as { ok?: unknown }).ok !== "boolean") {
      return null;
    }
    return payload as OnboardingReadinessSnapshot;
  } catch {
    return null;
  }
}

export function useOnboardingReadiness(options?: {
  enabled?: boolean;
}): UseOnboardingReadinessResult {
  const enabled = options?.enabled ?? true;
  const query = useQuery<OnboardingReadinessSnapshot | null>({
    queryKey: ONBOARDING_READINESS_QUERY_KEY,
    queryFn: () => fetchOnboardingReadiness(),
    enabled,
    retry: false,
    staleTime: 60_000,
  });

  const readiness = query?.data ?? null;
  const isLoading = Boolean(query?.isLoading);
  return {
    readiness,
    isLoading,
    unavailable: enabled && !isLoading && readiness === null,
    refetch: query?.refetch,
  };
}
