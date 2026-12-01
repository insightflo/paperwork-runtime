export type RedactionMatchKind =
  | "bearer_token"
  | "basic_token"
  | "sensitive_header"
  | "secret_assignment"
  | "api_key"
  | "private_key_block"
  | "jwt"
  | "basic_auth_url";

export interface RedactionResult {
  sanitized: string;
  redactionCount: number;
  kinds: RedactionMatchKind[];
}

const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/gi;
const BASIC_TOKEN_PATTERN = /\b(Basic\s+)[A-Za-z0-9+/=]{8,}(?![A-Za-z0-9+/=])/gi;
const AUTHORIZATION_OR_API_KEY_HEADER_PATTERN =
  /(\b(?:authorization|x-api-key)\s*:\s*)(?!\s*(?:bearer|basic)\s+)([^\r\n]+)/gi;
const COOKIE_HEADER_PATTERN = /(\bcookie\s*:\s*)([^\r\n]+)/gi;
const QUOTED_SECRET_ASSIGNMENT_PATTERN =
  /(\b(?:[a-z0-9]+[_-])?(?:key|token|secret|password)(?:[_-][a-z0-9]+)*\b\s*['"]?\s*[:=]\s*)(["'])[^"'\r\n]*\2/gi;
const SECRET_ASSIGNMENT_PATTERN =
  /(\b(?:[a-z0-9]+[_-])?(?:key|token|secret|password)(?:[_-][a-z0-9]+)*\b\s*['"]?\s*[:=]\s*)[^\s'";,\]\[]+/gi;
const BASIC_AUTH_URL_PATTERN = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/g;
const API_KEY_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;

const REDACTION_PRIORITY: readonly RedactionMatchKind[] = [
  "private_key_block",
  "jwt",
  "bearer_token",
  "basic_token",
  "sensitive_header",
  "secret_assignment",
  "basic_auth_url",
  "api_key",
];

const REDACTION_PATTERNS: Readonly<Record<RedactionMatchKind, readonly RegExp[]>> = {
  private_key_block: [PRIVATE_KEY_BLOCK_PATTERN],
  jwt: [JWT_PATTERN],
  bearer_token: [BEARER_TOKEN_PATTERN],
  basic_token: [BASIC_TOKEN_PATTERN],
  sensitive_header: [AUTHORIZATION_OR_API_KEY_HEADER_PATTERN, COOKIE_HEADER_PATTERN],
  secret_assignment: [QUOTED_SECRET_ASSIGNMENT_PATTERN, SECRET_ASSIGNMENT_PATTERN],
  basic_auth_url: [BASIC_AUTH_URL_PATTERN],
  api_key: [API_KEY_PATTERN],
};

function firstMatchIndex(text: string, patterns: readonly RegExp[]): number {
  return Math.min(...patterns.map((pattern) => {
    const matcher = new RegExp(pattern.source, pattern.flags);
    const match = matcher.exec(text);
    return match?.index ?? Number.MAX_SAFE_INTEGER;
  }));
}

function compareKindsByFirstMatch(
  left: RedactionMatchKind,
  right: RedactionMatchKind,
  firstPositions: ReadonlyMap<RedactionMatchKind, number>,
): number {
  const leftPosition = firstPositions.get(left) ?? Number.MAX_SAFE_INTEGER;
  const rightPosition = firstPositions.get(right) ?? Number.MAX_SAFE_INTEGER;
  if (leftPosition !== rightPosition) return leftPosition - rightPosition;
  return REDACTION_PRIORITY.indexOf(left) - REDACTION_PRIORITY.indexOf(right);
}

function replaceMatches(
  text: string,
  pattern: RegExp,
  recordMatch: () => void,
  format: (match: string, groups: Array<string | undefined>) => string,
): string {
  return text.replace(pattern, (match: string, ...args: unknown[]) => {
    recordMatch();
    const groups = args.slice(0, -2) as Array<string | undefined>;
    return format(match, groups);
  });
}

export function redactPromptSecrets(
  text: string,
  replacement = "[REDACTED]",
): RedactionResult {
  const firstPositions = new Map<RedactionMatchKind, number>();
  for (const kind of REDACTION_PRIORITY) {
    firstPositions.set(kind, firstMatchIndex(text, REDACTION_PATTERNS[kind]));
  }

  let sanitized = text;
  let redactionCount = 0;
  const matchedKinds = new Set<RedactionMatchKind>();
  const recordMatch = (kind: RedactionMatchKind): void => {
    redactionCount += 1;
    matchedKinds.add(kind);
  };
  const tokenOnly = () => replacement;
  const prefixedToken = (_match: string, groups: Array<string | undefined>) =>
    `${groups[0] ?? ""}${replacement}`;
  const apply = (
    kind: RedactionMatchKind,
    pattern: RegExp,
    format: (match: string, groups: Array<string | undefined>) => string = tokenOnly,
  ): void => {
    sanitized = replaceMatches(sanitized, pattern, () => recordMatch(kind), format);
  };

  apply("private_key_block", PRIVATE_KEY_BLOCK_PATTERN);
  apply("jwt", JWT_PATTERN);
  apply("bearer_token", BEARER_TOKEN_PATTERN, prefixedToken);
  apply("basic_token", BASIC_TOKEN_PATTERN, prefixedToken);
  apply("sensitive_header", AUTHORIZATION_OR_API_KEY_HEADER_PATTERN, prefixedToken);
  apply("sensitive_header", COOKIE_HEADER_PATTERN, prefixedToken);
  apply("secret_assignment", QUOTED_SECRET_ASSIGNMENT_PATTERN, (_match, groups) =>
    `${groups[0] ?? ""}${groups[1] ?? ""}${replacement}${groups[1] ?? ""}`);
  apply("secret_assignment", SECRET_ASSIGNMENT_PATTERN, prefixedToken);
  apply("basic_auth_url", BASIC_AUTH_URL_PATTERN, (_match, groups) =>
    `${groups[0] ?? ""}${groups[1] ?? ""}:${replacement}@`);
  apply("api_key", API_KEY_PATTERN);

  const kinds = REDACTION_PRIORITY
    .filter((kind) => matchedKinds.has(kind))
    .sort((left, right) => compareKindsByFirstMatch(left, right, firstPositions));

  return { sanitized, redactionCount, kinds };
}
