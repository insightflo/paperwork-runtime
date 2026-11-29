export interface LogDedupeOptions {
  stripLeadingTimestamps?: boolean;
  minRepeatToCollapse?: number;
}

export interface DedupedLogResult {
  text: string;
  inputLines: number;
  outputLines: number;
  collapsedLines: number;
}

const LEADING_TIMESTAMP_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\s*|\[\d{2}:\d{2}:\d{2}\]\s*)/;

function comparisonKey(line: string, stripLeadingTimestamps: boolean): string {
  if (!stripLeadingTimestamps) return line;
  return line.replace(LEADING_TIMESTAMP_PATTERN, "");
}

export function dedupeConsecutiveLogLines(
  raw: string,
  options?: LogDedupeOptions,
): DedupedLogResult {
  if (raw === "") {
    return {
      text: "",
      inputLines: 0,
      outputLines: 0,
      collapsedLines: 0,
    };
  }

  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const minRepeat = Math.max(2, Math.floor(options?.minRepeatToCollapse ?? 2));
  const stripLeadingTimestamps = options?.stripLeadingTimestamps === true;
  const output: string[] = [];
  let outputLines = 0;
  let index = 0;

  while (index < lines.length) {
    const firstLine = lines[index];
    const key = comparisonKey(firstLine, stripLeadingTimestamps);
    let count = 1;

    while (
      index + count < lines.length &&
      comparisonKey(lines[index + count], stripLeadingTimestamps) === key
    ) {
      count += 1;
    }

    if (count >= minRepeat) {
      output.push(`${firstLine}  [... repeated ${count - 1} more times]`);
      outputLines += 1;
    } else {
      for (let offset = 0; offset < count; offset += 1) {
        output.push(lines[index + offset]);
      }
      outputLines += count;
    }

    index += count;
  }

  return {
    text: output.join("\n"),
    inputLines: lines.length,
    outputLines,
    collapsedLines: Math.max(0, lines.length - outputLines),
  };
}
