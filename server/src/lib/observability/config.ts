export interface LangfuseConfig {
  enabled: boolean;
  publicKey: string;
  secretKey: string;
  baseUrl: string;
  captureContent: boolean;
  maxFieldBytes: number;
  flushIntervalMs: number;
  batchSize: number;
  timeoutMs: number;
  maxSpanQueue: number;
  maxScoreQueue: number;
}

const TRUTHY_ENV_VALUES = new Set(["1", "true", "yes", "on"]);

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  return TRUTHY_ENV_VALUES.has(value.trim().toLowerCase());
}

function parseClampedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeHttpBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return "";
  }
}

export function readLangfuseConfig(env: NodeJS.ProcessEnv = process.env): LangfuseConfig {
  const explicitEnabled = isTruthyEnv(env.PAPERWORK_LANGFUSE_ENABLED);
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim() ?? "";
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim() ?? "";
  const baseUrl =
    normalizeHttpBaseUrl(env.LANGFUSE_BASE_URL) ||
    normalizeHttpBaseUrl(env.LANGFUSE_HOST);

  const captureContent = isTruthyEnv(env.PAPERWORK_LANGFUSE_CAPTURE_CONTENT);
  const defaultMaxFieldBytes = captureContent ? 32_768 : 4_096;

  return {
    enabled: Boolean(explicitEnabled && publicKey && secretKey && baseUrl),
    publicKey,
    secretKey,
    baseUrl,
    captureContent,
    maxFieldBytes: parseClampedInt(
      env.PAPERWORK_LANGFUSE_MAX_FIELD_BYTES,
      defaultMaxFieldBytes,
      256,
      65_536,
    ),
    flushIntervalMs: parseClampedInt(
      env.PAPERWORK_LANGFUSE_FLUSH_INTERVAL_MS,
      2_000,
      250,
      30_000,
    ),
    batchSize: parseClampedInt(env.PAPERWORK_LANGFUSE_BATCH_SIZE, 64, 1, 256),
    timeoutMs: parseClampedInt(env.PAPERWORK_LANGFUSE_TIMEOUT_MS, 5_000, 500, 15_000),
    maxSpanQueue: parseClampedInt(env.PAPERWORK_LANGFUSE_MAX_SPAN_QUEUE, 512, 1, 8_192),
    maxScoreQueue: parseClampedInt(env.PAPERWORK_LANGFUSE_MAX_SCORE_QUEUE, 128, 1, 4_096),
  };
}

export function isLangfuseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readLangfuseConfig(env).enabled;
}
