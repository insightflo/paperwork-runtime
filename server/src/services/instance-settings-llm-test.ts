import type {
  InstanceDiskRetentionSettings,
  PatchInstanceDiskRetentionSettings,
} from "@paperclipai/shared/types/disk-retention";
import type { LlmStructuredConnectionTestResult } from "@paperclipai/shared/types/instance";
import { instanceDiskRetentionSettingsSchema } from "@paperclipai/shared/validators/disk-retention";
import type { LlmStructuredTestConnectionInput } from "@paperclipai/shared/validators/instance";

export function normalizeDiskRetentionSettings(raw: unknown): InstanceDiskRetentionSettings | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const shape = instanceDiskRetentionSettingsSchema.shape;
  const out: InstanceDiskRetentionSettings = {};
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    const parsed = shape[key].safeParse(source[key]);
    if (parsed.success && parsed.data !== undefined) {
      (out as Record<string, unknown>)[key] = parsed.data;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeDiskRetentionPatch(
  current: InstanceDiskRetentionSettings | undefined,
  patch: PatchInstanceDiskRetentionSettings | null | undefined,
): InstanceDiskRetentionSettings | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return current;
  const merged: Record<string, unknown> = { ...(current ?? {}) };
  for (const [key, val] of Object.entries(patch)) {
    if (val === null) delete merged[key];
    else if (val !== undefined) merged[key] = val;
  }
  return normalizeDiskRetentionSettings(merged);
}

export async function runLlmStructuredConnectionTest(
  input: LlmStructuredTestConnectionInput,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<LlmStructuredConnectionTestResult> {
  if (!apiKey) return { ok: false, latencyMs: 0, models: [], error: "api_key_required" };
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  let statusCode: number | undefined;
  const result = (models: string[], error?: string): LlmStructuredConnectionTestResult => ({
    ok: !error,
    statusCode,
    latencyMs: Math.round(performance.now() - start),
    models,
    ...(error ? { error } : {}),
  });
  try {
    const response = await fetchImpl(`${input.baseUrl.replace(/\/$/, "")}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal: controller.signal,
      redirect: "error",
    });
    statusCode = response.status;
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return result([], "upstream_http_error");
    }
    const payload = await response.json();
    const entries = Array.isArray(payload) ? payload : payload?.data ?? payload?.models;
    if (!Array.isArray(entries)) return result([], "invalid_models_response");
    const models = new Set<string>();
    for (const entry of entries) {
      const value = typeof entry === "string" ? entry : entry?.id ?? entry?.name;
      if (typeof value === "string" && value.trim() && !value.includes(apiKey)) models.add(value.trim());
    }
    return result([...models].sort().slice(0, 200));
  } catch (err) {
    return result(
      [],
      controller.signal.aborted
        ? "timeout"
        : err instanceof SyntaxError && statusCode !== undefined
          ? "invalid_models_response"
          : "network_error",
    );
  } finally {
    clearTimeout(timer);
  }
}
