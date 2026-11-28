export interface TokenEstimateResult {
  estimatedTokens: number;
  asciiChars: number;
  cjkChars: number;
  codeFenceBlocks: number;
}

const CJK_CHAR_PATTERN = /[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

export function estimatePromptTokens(text: string): TokenEstimateResult {
  let asciiChars = 0;
  let cjkChars = 0;
  let otherChars = 0;

  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    if (code <= 0x7f) asciiChars += 1;
    else if (CJK_CHAR_PATTERN.test(char)) cjkChars += 1;
    else otherChars += 1;
  }

  const fenceMarkerCount = text.match(/```/g)?.length ?? 0;
  const codeFenceBlocks = Math.floor(fenceMarkerCount / 2);
  const estimatedTokens = Math.ceil(asciiChars / 4 + cjkChars * 1.15 + otherChars / 2) + codeFenceBlocks * 4;

  return { estimatedTokens, asciiChars, cjkChars, codeFenceBlocks };
}

export function estimateMessageListTokens(messages: readonly { role: string; content: string }[]): number {
  if (messages.length === 0) return 0;

  let total = 2;
  for (const message of messages) {
    total += estimatePromptTokens(message.content).estimatedTokens + 4;
  }
  return total;
}
