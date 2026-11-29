export type CollapseRepeatedLinesOptions = {
  minRunLength?: number;
  ignoreBlankLines?: boolean;
  trimForCompare?: boolean;
};

export type CollapseRepeatedLinesResult = {
  text: string;
  collapsedRuns: number;
  linesRemoved: number;
  charsSaved: number;
};

function normalizeMinRunLength(value: number | undefined): number {
  const minRunLength = value ?? 3;
  return !Number.isFinite(minRunLength) || minRunLength < 2 ? 2 : minRunLength;
}

export function collapseRepeatedLines(
  raw: string,
  options?: CollapseRepeatedLinesOptions,
): CollapseRepeatedLinesResult {
  const minRunLength = normalizeMinRunLength(options?.minRunLength);
  const ignoreBlankLines = options?.ignoreBlankLines ?? true;
  const trimForCompare = options?.trimForCompare ?? false;
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const output: string[] = [];

  let collapsedRuns = 0;
  let linesRemoved = 0;
  let runStart = 0;

  while (runStart < lines.length) {
    const firstLine = lines[runStart];
    const comparison = trimForCompare ? firstLine.trim() : firstLine;
    let runEnd = runStart + 1;

    while (runEnd < lines.length) {
      const candidate = lines[runEnd];
      const candidateComparison = trimForCompare ? candidate.trim() : candidate;
      if (candidateComparison !== comparison) {
        break;
      }
      runEnd += 1;
    }

    const count = runEnd - runStart;
    const blankRun = firstLine.trim() === "";
    const collapsible = count >= minRunLength && !(ignoreBlankLines && blankRun);

    if (collapsible) {
      output.push(`${firstLine} [repeated ${count}x]`);
      collapsedRuns += 1;
      linesRemoved += count - 1;
    } else {
      for (let index = runStart; index < runEnd; index += 1) {
        output.push(lines[index]);
      }
    }

    runStart = runEnd;
  }

  const text = output.join("\n");

  return {
    text,
    collapsedRuns,
    linesRemoved,
    charsSaved: Math.max(0, raw.length - text.length),
  };
}
