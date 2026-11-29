export type SanitizeEnvDumpOptions = {
  dropNoiseVars?: boolean;
  maxValueChars?: number;
  extraNoisePrefixes?: readonly string[];
};

export type SanitizeEnvDumpResult = {
  text: string;
  redactedCount: number;
  droppedCount: number;
  truncatedCount: number;
  charsSaved: number;
};

const DEFAULT_MAX_VALUE_CHARS = 160;
const REDACTED_VALUE = "[REDACTED]";
const TRUNCATION_SUFFIX = "...[truncated]";

const SENSITIVE_ENV_KEY_PATTERN = /(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH|CREDENTIAL|COOKIE|DATABASE_URL|CONNECTION_STRING|SIGNING_KEY)/;
const ENV_LINE_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const DEFAULT_NOISE_PREFIXES: readonly string[] = [
  "LS_COLORS",
  "LSCOLORS",
  "LESS_TERMCAP_",
  "BASH_FUNC_",
  "ZSH_",
  "TERM_SESSION_",
  "__CF",
];

export function isSensitiveEnvKey(key: string): boolean {
  return SENSITIVE_ENV_KEY_PATTERN.test(key.toUpperCase());
}

function normalizeMaxValueChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_VALUE_CHARS;
  }
  return Math.floor(value);
}

function isNoiseEnvKey(key: string, noisePrefixes: readonly string[]): boolean {
  return noisePrefixes.some((prefix) => prefix.length > 0 && key.startsWith(prefix));
}

function truncateEnvValue(value: string, maxValueChars: number): string {
  if (value.length <= maxValueChars) return value;
  if (maxValueChars >= TRUNCATION_SUFFIX.length) {
    return `${value.slice(0, maxValueChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  }
  return value.slice(0, maxValueChars);
}

export function sanitizeEnvDump(
  rawDump: string,
  options?: SanitizeEnvDumpOptions,
): SanitizeEnvDumpResult {
  const dropNoiseVars = options?.dropNoiseVars ?? true;
  const maxValueChars = normalizeMaxValueChars(options?.maxValueChars);
  const noisePrefixes = [
    ...DEFAULT_NOISE_PREFIXES,
    ...(options?.extraNoisePrefixes ?? []),
  ];
  const outputLines: string[] = [];
  let redactedCount = 0;
  let droppedCount = 0;
  let truncatedCount = 0;

  for (const line of rawDump.replace(/\r\n/g, "\n").split("\n")) {
    const match = line.match(ENV_LINE_PATTERN);
    if (!match) {
      outputLines.push(line);
      continue;
    }

    const key = match[1] ?? "";
    const value = match[2] ?? "";

    if (dropNoiseVars && isNoiseEnvKey(key, noisePrefixes)) {
      droppedCount += 1;
      continue;
    }

    if (isSensitiveEnvKey(key)) {
      outputLines.push(`${key}=${REDACTED_VALUE}`);
      redactedCount += 1;
      continue;
    }

    if (value.length > maxValueChars) {
      outputLines.push(`${key}=${truncateEnvValue(value, maxValueChars)}`);
      truncatedCount += 1;
      continue;
    }

    outputLines.push(line);
  }

  const text = outputLines.join("\n");
  return {
    text,
    redactedCount,
    droppedCount,
    truncatedCount,
    charsSaved: Math.max(0, rawDump.length - text.length),
  };
}
