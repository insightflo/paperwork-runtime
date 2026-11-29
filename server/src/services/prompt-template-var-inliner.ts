const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
const TRUNCATION_SUFFIX = "...[truncated]";
const DEFAULT_MAX_VAR_CHARS = 2_000;

export type InlineTemplateOptions = {
  maxVarChars?: number;
  missingPlaceholder?: string;
  preserveMissingToken?: boolean;
};

export type InlineTemplateResult = {
  text: string;
  substitutedKeys: string[];
  missingKeys: string[];
  truncatedKeys: string[];
  charsSavedByTruncation: number;
};

function sanitizeMaxVarChars(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_MAX_VAR_CHARS;
  return Math.floor(value);
}

function pushFirstSeen(target: string[], seen: Set<string>, key: string): void {
  if (seen.has(key)) return;
  seen.add(key);
  target.push(key);
}

function truncateValue(value: string, maxVarChars: number): string {
  if (maxVarChars >= TRUNCATION_SUFFIX.length) {
    return `${value.slice(0, maxVarChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
  }
  return value.slice(0, maxVarChars);
}

export function inlineBoundedPromptTemplate(
  template: string,
  vars: Readonly<Record<string, string | undefined>>,
  options: InlineTemplateOptions = {},
): InlineTemplateResult {
  const maxVarChars = sanitizeMaxVarChars(options.maxVarChars);
  const preserveMissingToken = options.preserveMissingToken ?? true;
  const substitutedKeys: string[] = [];
  const missingKeys: string[] = [];
  const truncatedKeys: string[] = [];
  const seenSubstitutedKeys = new Set<string>();
  const seenMissingKeys = new Set<string>();
  const seenTruncatedKeys = new Set<string>();
  let charsSavedByTruncation = 0;

  const text = template.replace(PLACEHOLDER_PATTERN, (token: string, key: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) {
      const value = vars[key];
      if (value !== undefined) {
        pushFirstSeen(substitutedKeys, seenSubstitutedKeys, key);
        if (value.length > maxVarChars) {
          pushFirstSeen(truncatedKeys, seenTruncatedKeys, key);
          const trimmedValue = truncateValue(value, maxVarChars);
          charsSavedByTruncation += value.length - trimmedValue.length;
          return trimmedValue;
        }
        return value;
      }
    }

    pushFirstSeen(missingKeys, seenMissingKeys, key);
    if (options.missingPlaceholder !== undefined) return options.missingPlaceholder;
    if (!preserveMissingToken) return "";
    return token;
  });

  return {
    text,
    substitutedKeys,
    missingKeys,
    truncatedKeys,
    charsSavedByTruncation,
  };
}
