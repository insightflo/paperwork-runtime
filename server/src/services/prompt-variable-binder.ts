export interface BindVariablesOptions {
  maxValueChars?: number;
  missingPolicy?: "keep" | "empty" | "error";
}

export interface BoundPromptResult {
  rendered: string;
  boundKeys: string[];
  missingKeys: string[];
  truncatedKeys: string[];
}

const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

function pushFirstSeen(target: string[], seen: Set<string>, key: string): void {
  if (seen.has(key)) return;
  seen.add(key);
  target.push(key);
}

export function bindPromptVariables(
  template: string,
  variables: Readonly<Record<string, string | number | boolean | null | undefined>>,
  options: BindVariablesOptions = {},
): BoundPromptResult {
  const missingPolicy = options.missingPolicy ?? "keep";
  const maxValueChars = options.maxValueChars;
  const boundKeys: string[] = [];
  const missingKeys: string[] = [];
  const truncatedKeys: string[] = [];
  const seenBoundKeys = new Set<string>();
  const seenMissingKeys = new Set<string>();
  const seenTruncatedKeys = new Set<string>();

  const rendered = template.replace(PLACEHOLDER_PATTERN, (token: string, key: string) => {
    const value = variables[key];
    if (!Object.prototype.hasOwnProperty.call(variables, key) || value === null || value === undefined) {
      pushFirstSeen(missingKeys, seenMissingKeys, key);
      if (missingPolicy === "error") {
        throw new Error(`Missing prompt variable: ${key}`);
      }
      return missingPolicy === "empty" ? "" : token;
    }

    pushFirstSeen(boundKeys, seenBoundKeys, key);
    const renderedValue = String(value);
    if (typeof maxValueChars === "number" && maxValueChars > 3 && renderedValue.length > maxValueChars) {
      pushFirstSeen(truncatedKeys, seenTruncatedKeys, key);
      return `${renderedValue.slice(0, maxValueChars - 3)}...`;
    }
    return renderedValue;
  });

  return {
    rendered,
    boundKeys,
    missingKeys,
    truncatedKeys,
  };
}
