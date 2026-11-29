export const DEFAULT_TRACKING_PARAMS: readonly string[] = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "si",
];

export type StripUrlTrackingOptions = {
  extraParams?: readonly string[];
  preserveParams?: readonly string[];
};

export type StripUrlTrackingResult = {
  text: string;
  urlsScanned: number;
  urlsModified: number;
  paramsRemoved: number;
  charsSaved: number;
};

const URL_PATTERN = /https?:\/\/[^\s<>)"'\]]+/g;
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

function normalizeParamNames(params: readonly string[]): Set<string> {
  return new Set(params.map((param) => param.toLowerCase()));
}

function splitTrailingPunctuation(candidate: string): { urlText: string; trailing: string } {
  let end = candidate.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(candidate.charAt(end - 1))) {
    end -= 1;
  }
  return {
    urlText: candidate.slice(0, end),
    trailing: candidate.slice(end),
  };
}

export function stripTrackingParamsFromUrls(
  text: string,
  options?: StripUrlTrackingOptions,
): StripUrlTrackingResult {
  const stripParams = normalizeParamNames([
    ...DEFAULT_TRACKING_PARAMS,
    ...(options?.extraParams ?? []),
  ]);
  const preserveParams = normalizeParamNames(options?.preserveParams ?? []);
  let resultText = "";
  let lastIndex = 0;
  let urlsScanned = 0;
  let urlsModified = 0;
  let paramsRemoved = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const candidate = match[0];
    const matchIndex = match.index ?? 0;
    urlsScanned += 1;
    resultText += text.slice(lastIndex, matchIndex);

    const { urlText, trailing } = splitTrailingPunctuation(candidate);
    let replacement = candidate;

    try {
      const url = new URL(urlText);
      const keysToDelete = new Set<string>();
      let removedCount = 0;

      for (const [key] of url.searchParams.entries()) {
        const normalizedKey = key.toLowerCase();
        if (!stripParams.has(normalizedKey) || preserveParams.has(normalizedKey)) {
          continue;
        }
        keysToDelete.add(key);
        removedCount += 1;
      }

      for (const key of keysToDelete) {
        url.searchParams.delete(key);
      }

      if (removedCount > 0) {
        replacement = `${url.toString()}${trailing}`;
        urlsModified += 1;
        paramsRemoved += removedCount;
      }
    } catch {
      replacement = candidate;
    }

    resultText += replacement;
    lastIndex = matchIndex + candidate.length;
  }

  resultText += text.slice(lastIndex);

  return {
    text: resultText,
    urlsScanned,
    urlsModified,
    paramsRemoved,
    charsSaved: Math.max(0, text.length - resultText.length),
  };
}
