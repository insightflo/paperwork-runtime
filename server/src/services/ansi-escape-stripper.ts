export type StripAnsiOptions = {
  collapseCarriageReturnProgress?: boolean;
};

export type StripAnsiResult = {
  text: string;
  sequencesRemoved: number;
  progressOverwritesCollapsed: number;
  charsSaved: number;
};

const CSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OSC_SEQUENCE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const TWO_BYTE_ESC_SEQUENCE = /\x1b[@-Z\\-_]/g;

function stripCountedSequences(input: string, pattern: RegExp, onSequence: () => void): string {
  return input.replace(pattern, () => {
    onSequence();
    return "";
  });
}

export function stripAnsiAndProgressNoise(raw: string, options?: StripAnsiOptions): StripAnsiResult {
  let sequencesRemoved = 0;
  const countSequence = () => {
    sequencesRemoved += 1;
  };

  let text = stripCountedSequences(raw, CSI_SEQUENCE, countSequence);
  text = stripCountedSequences(text, OSC_SEQUENCE, countSequence);
  text = stripCountedSequences(text, TWO_BYTE_ESC_SEQUENCE, countSequence);
  text = text.replace(/\r\n/g, "\n");

  let progressOverwritesCollapsed = 0;
  if (options?.collapseCarriageReturnProgress ?? true) {
    text = text
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;

        progressOverwritesCollapsed += line.split("\r").length - 1;
        return line.slice(line.lastIndexOf("\r") + 1);
      })
      .join("\n");
  }

  return {
    text,
    sequencesRemoved,
    progressOverwritesCollapsed,
    charsSaved: Math.max(0, raw.length - text.length),
  };
}
