import { describe, expect, it } from "vitest";
import { stripAnsiAndProgressNoise } from "../services/ansi-escape-stripper.js";

describe("stripAnsiAndProgressNoise", () => {
  it("leaves plain text untouched", () => {
    const raw = "plain text\nsecond line";

    expect(stripAnsiAndProgressNoise(raw)).toEqual({
      text: raw,
      sequencesRemoved: 0,
      progressOverwritesCollapsed: 0,
      charsSaved: 0,
    });
  });

  it("strips SGR color sequences and counts each one", () => {
    const result = stripAnsiAndProgressNoise("\x1b[31mred\x1b[0m");

    expect(result).toEqual({
      text: "red",
      sequencesRemoved: 2,
      progressOverwritesCollapsed: 0,
      charsSaved: 9,
    });
  });

  it("strips OSC title and hyperlink sequences", () => {
    const result = stripAnsiAndProgressNoise(
      "before\x1b]0;title\x07middle\x1b]8;;https://example.com\x1b\\after",
    );

    expect(result.text).toBe("beforemiddleafter");
    expect(result.sequencesRemoved).toBe(2);
    expect(result.progressOverwritesCollapsed).toBe(0);
  });

  it("collapses carriage-return progress overwrites to the final segment", () => {
    const result = stripAnsiAndProgressNoise("10%\r50%\r100%");

    expect(result).toEqual({
      text: "100%",
      sequencesRemoved: 0,
      progressOverwritesCollapsed: 2,
      charsSaved: 8,
    });
  });

  it("normalizes CRLF to LF without counting it as progress overwrite", () => {
    const result = stripAnsiAndProgressNoise("first\r\nsecond");

    expect(result).toEqual({
      text: "first\nsecond",
      sequencesRemoved: 0,
      progressOverwritesCollapsed: 0,
      charsSaved: 1,
    });
  });

  it("preserves carriage returns when progress collapse is disabled", () => {
    const raw = "10%\r50%\r100%";

    expect(stripAnsiAndProgressNoise(raw, { collapseCarriageReturnProgress: false })).toEqual({
      text: raw,
      sequencesRemoved: 0,
      progressOverwritesCollapsed: 0,
      charsSaved: 0,
    });
  });

  it("reports charsSaved accurately across escape, CRLF, and progress removal", () => {
    const raw = "\x1b[32m10%\r50%\x1b[0m\r\ndone";
    const result = stripAnsiAndProgressNoise(raw);

    expect(result.text).toBe("50%\ndone");
    expect(result.sequencesRemoved).toBe(2);
    expect(result.progressOverwritesCollapsed).toBe(1);
    expect(result.charsSaved).toBe(14);
  });

  it("strips two-byte escape sequences", () => {
    const result = stripAnsiAndProgressNoise("foo\x1b@bar");

    expect(result.text).toBe("foobar");
    expect(result.sequencesRemoved).toBe(1);
  });
});
