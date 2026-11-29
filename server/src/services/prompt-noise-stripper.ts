export interface StripNoiseOptions {
  stripAnsi?: boolean;
  stripHtmlComments?: boolean;
  stripZeroWidth?: boolean;
}

export interface StrippedNoiseResult {
  cleaned: string;
  ansiCodesRemoved: number;
  htmlCommentsRemoved: number;
  zeroWidthCharsRemoved: number;
  savedChars: number;
}

export function stripPromptNoise(raw: string, options?: StripNoiseOptions): StrippedNoiseResult {
  let cleaned = raw;
  let ansiCodesRemoved = 0;
  let htmlCommentsRemoved = 0;
  let zeroWidthCharsRemoved = 0;

  if (options?.stripAnsi !== false) {
    cleaned = cleaned.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, () => {
      ansiCodesRemoved += 1;
      return "";
    });
  }

  if (options?.stripHtmlComments !== false) {
    cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, () => {
      htmlCommentsRemoved += 1;
      return "";
    });
  }

  if (options?.stripZeroWidth !== false) {
    cleaned = cleaned.replace(/[\u200B-\u200D\uFEFF]/g, () => {
      zeroWidthCharsRemoved += 1;
      return "";
    });
  }

  return {
    cleaned,
    ansiCodesRemoved,
    htmlCommentsRemoved,
    zeroWidthCharsRemoved,
    savedChars: Math.max(0, raw.length - cleaned.length),
  };
}
