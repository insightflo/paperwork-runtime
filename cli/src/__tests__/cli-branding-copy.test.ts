import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { printPaperclipCliBanner, printPaperworkCliBanner } from "../utils/banner.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const checksDir = path.resolve(testDir, "../checks");
const promptsDir = path.resolve(testDir, "../prompts");

function readTsFiles(dir: string): Array<{ file: string; source: string }> {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((file) => ({
      file,
      source: fs.readFileSync(path.join(dir, file), "utf8"),
    }));
}

describe("CLI Wave 1 branding copy", () => {
  it("keeps repairHint strings free of legacy paperclipai CLI commands", () => {
    const offenders: string[] = [];

    for (const { file, source } of readTsFiles(checksDir)) {
      const repairHintLines = source
        .split("\n")
        .filter((line) => line.includes("repairHint"));
      for (const line of repairHintLines) {
        if (line.includes("paperclipai")) {
          offenders.push(`${file}: ${line.trim()}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("keeps prompt placeholder strings free of legacy paperclip branding", () => {
    const offenders: string[] = [];

    for (const { file, source } of readTsFiles(promptsDir)) {
      const placeholderLines = source
        .split("\n")
        .filter((line) => line.includes("placeholder:"));
      for (const line of placeholderLines) {
        if (/paperclip(ai)?/i.test(line)) {
          offenders.push(`${file}: ${line.trim()}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("exposes printPaperworkCliBanner with printPaperclipCliBanner compat alias", () => {
    expect(printPaperclipCliBanner).toBe(printPaperworkCliBanner);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      printPaperworkCliBanner();
      expect(logSpy).toHaveBeenCalledTimes(1);
      const output = String(logSpy.mock.calls[0]?.[0] ?? "");
      expect(output).toContain("Open-source orchestration for zero-human companies");
    } finally {
      logSpy.mockRestore();
    }
  });
});
