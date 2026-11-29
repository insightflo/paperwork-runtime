export type CompactDockerLogsOptions = {
  stripTimestamps?: boolean;
  dropHealthChecks?: boolean;
  deduplicateConsecutivePrefix?: boolean;
};

export type CompactDockerLogsResult = {
  text: string;
  healthChecksDropped: number;
  timestampsStripped: number;
  prefixesCompacted: number;
  charsSaved: number;
};

const DOCKER_COMPOSE_PREFIX_PATTERN = /^([a-zA-Z0-9._-]+)\s+\|\s+(.*)$/;
const REPLICA_SUFFIX_PATTERN = /(?:-1|_1)$/;
const HEALTH_CHECK_PATTERN = /\b(?:GET|HEAD)\s+\/(?:api\/)?(?:healthz?|livez?|readyz?)\b.*\b200\b/i;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/;

function normalizeComposeServiceName(prefix: string): string {
  return prefix.replace(REPLICA_SUFFIX_PATTERN, "");
}

function emptyResult(): CompactDockerLogsResult {
  return {
    text: "",
    healthChecksDropped: 0,
    timestampsStripped: 0,
    prefixesCompacted: 0,
    charsSaved: 0,
  };
}

export function compactContainerLogs(
  rawLogs: string,
  options?: CompactDockerLogsOptions,
): CompactDockerLogsResult {
  const normalizedLogs = rawLogs.replace(/\r\n/g, "\n");
  if (normalizedLogs.length === 0) return emptyResult();

  const stripTimestamps = options?.stripTimestamps ?? true;
  const dropHealthChecks = options?.dropHealthChecks ?? true;
  const deduplicateConsecutivePrefix = options?.deduplicateConsecutivePrefix ?? true;

  const hasTrailingNewline = normalizedLogs.endsWith("\n");
  const lines = normalizedLogs.split("\n");
  if (hasTrailingNewline) lines.pop();

  const emittedLines: string[] = [];
  let previousPrefix: string | null = null;
  let healthChecksDropped = 0;
  let timestampsStripped = 0;
  let prefixesCompacted = 0;

  for (const line of lines) {
    const prefixMatch = DOCKER_COMPOSE_PREFIX_PATTERN.exec(line);
    const rawPrefix = prefixMatch?.[1];
    const prefix = rawPrefix === undefined ? null : normalizeComposeServiceName(rawPrefix);
    let message = prefixMatch?.[2] ?? line;

    if (dropHealthChecks && HEALTH_CHECK_PATTERN.test(message)) {
      healthChecksDropped += 1;
      continue;
    }

    if (stripTimestamps) {
      const messageWithoutTimestamp = message.replace(ISO_TIMESTAMP_PATTERN, "");
      if (messageWithoutTimestamp !== message) {
        timestampsStripped += 1;
        message = messageWithoutTimestamp;
      }
    }

    if (prefix === null) {
      emittedLines.push(message);
    } else if (deduplicateConsecutivePrefix && previousPrefix === prefix) {
      emittedLines.push(`  ${message}`);
      prefixesCompacted += 1;
    } else {
      emittedLines.push(`[${prefix}] ${message}`);
    }

    previousPrefix = prefix;
  }

  let text = emittedLines.join("\n");
  if (hasTrailingNewline) text += "\n";

  return {
    text,
    healthChecksDropped,
    timestampsStripped,
    prefixesCompacted,
    charsSaved: Math.max(0, rawLogs.length - text.length),
  };
}
