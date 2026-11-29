export interface StripNoiseOptions {
  stripAnsi?: boolean;
  stripHtmlComments?: boolean;
  stripZeroWidth?: boolean;
  /** ZWNJ/ZWJ 도 제거한다. 이모지 합성·인도계 문자 표기를 깨므로 기본값은 false 다. */
  stripJoiners?: boolean;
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
    cleaned = cleaned.replace(/[\u200B\uFEFF]/g, () => {
      zeroWidthCharsRemoved += 1;
      return "";
    });
  }

  if (options?.stripJoiners === true) {
    cleaned = cleaned.replace(/[\u200C\u200D]/g, () => {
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
