export interface ToolArgRedactionOptions {
  sensitiveKeyPatterns?: readonly string[];
  replacement?: string;
  maxDepth?: number;
}

export interface RedactedToolArgsResult {
  redacted: unknown;
  redactedPaths: string[];
  redactedCount: number;
}

export const DEFAULT_SENSITIVE_KEY_PATTERNS: readonly string[] = [
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "api_key",
  "authorization",
  "cookie",
  "private_key",
  "privatekey",
  "credential",
  "access_key",
];

const DEFAULT_MAX_DEPTH = 8;

interface RedactionContext {
  sensitiveKeyPatterns: readonly string[];
  replacement: string;
  maxDepth: number;
  redactedPaths: string[];
  redactedCount: number;
}

function normalizeMaxDepth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_DEPTH;
  return Math.max(0, Math.floor(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSensitiveKey(key: string, sensitiveKeyPatterns: readonly string[]): boolean {
  const normalizedKey = key.toLowerCase();
  return sensitiveKeyPatterns.some((pattern) => normalizedKey.includes(pattern));
}

function objectKeyPath(parentPath: string, key: string): string {
  return parentPath === "" ? key : `${parentPath}.${key}`;
}

function arrayIndexPath(parentPath: string, index: number): string {
  return `${parentPath}[${index}]`;
}

function cloneAndRedact(value: unknown, path: string, depth: number, context: RedactionContext): unknown {
  if (depth > context.maxDepth) return value;

  if (Array.isArray(value)) {
    return value.map((item, index) =>
      cloneAndRedact(item, arrayIndexPath(path, index), depth + 1, context),
    );
  }

  if (!isPlainObject(value)) return value;

  const clone: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(value)) {
    const childPath = objectKeyPath(path, key);
    if (isSensitiveKey(key, context.sensitiveKeyPatterns)) {
      clone[key] = context.replacement;
      context.redactedPaths.push(childPath);
      context.redactedCount += 1;
      continue;
    }
    clone[key] = cloneAndRedact(childValue, childPath, depth + 1, context);
  }
  return clone;
}

export function redactToolArgs(
  args: unknown,
  options?: ToolArgRedactionOptions,
): RedactedToolArgsResult {
  const context: RedactionContext = {
    sensitiveKeyPatterns: (options?.sensitiveKeyPatterns ?? DEFAULT_SENSITIVE_KEY_PATTERNS)
      .map((pattern) => pattern.toLowerCase()),
    replacement: options?.replacement ?? "[REDACTED]",
    maxDepth: normalizeMaxDepth(options?.maxDepth),
    redactedPaths: [],
    redactedCount: 0,
  };

  return {
    redacted: cloneAndRedact(args, "", 0, context),
    redactedPaths: context.redactedPaths,
    redactedCount: context.redactedCount,
  };
}
