export type RedactionMatchKind =
  | "bearer_token"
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
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/g;
const BASIC_AUTH_URL_PATTERN = /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/g;
const API_KEY_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g;

const REDACTION_PRIORITY: readonly RedactionMatchKind[] = [
  "private_key_block",
  "jwt",
  "bearer_token",
  "basic_auth_url",
  "api_key",
];

const REDACTION_PATTERNS: Readonly<Record<RedactionMatchKind, RegExp>> = {
  private_key_block: PRIVATE_KEY_BLOCK_PATTERN,
  jwt: JWT_PATTERN,
  bearer_token: BEARER_TOKEN_PATTERN,
  basic_auth_url: BASIC_AUTH_URL_PATTERN,
  api_key: API_KEY_PATTERN,
};

function firstMatchIndex(text: string, pattern: RegExp): number {
  const matcher = new RegExp(pattern.source, pattern.flags);
  const match = matcher.exec(text);
  return match?.index ?? Number.MAX_SAFE_INTEGER;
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

  sanitized = sanitized.replace(PRIVATE_KEY_BLOCK_PATTERN, () => {
    recordMatch("private_key_block");
    return replacement;
  });

  sanitized = sanitized.replace(JWT_PATTERN, () => {
    recordMatch("jwt");
    return replacement;
  });

  sanitized = sanitized.replace(
    BEARER_TOKEN_PATTERN,
    (_match: string, bearerPrefix: string) => {
      recordMatch("bearer_token");
      return `${bearerPrefix}${replacement}`;
    },
  );

  sanitized = sanitized.replace(
    BASIC_AUTH_URL_PATTERN,
    (_match: string, scheme: string, username: string) => {
      recordMatch("basic_auth_url");
      return `${scheme}${username}:${replacement}@`;
    },
  );

  sanitized = sanitized.replace(API_KEY_PATTERN, () => {
    recordMatch("api_key");
    return replacement;
  });

  const kinds = REDACTION_PRIORITY
    .filter((kind) => matchedKinds.has(kind))
    .sort((left, right) => compareKindsByFirstMatch(left, right, firstPositions));

  return { sanitized, redactionCount, kinds };
}
