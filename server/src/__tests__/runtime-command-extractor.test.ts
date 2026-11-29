import { beforeEach, describe, expect, it, vi } from "vitest";
import { extractRuntimeCommandViaRust } from "../services/runtime-guard-core-client.js";
import { canLineContainRuntimeCommand, extractRuntimeCommand } from "../services/runtime-command-extractor.js";

vi.mock("../services/runtime-guard-core-client.js", () => ({
  extractRuntimeCommandViaRust: vi.fn(() => "extracted-command"),
}));

const mockedExtract = vi.mocked(extractRuntimeCommandViaRust);

describe("runtime command extraction fast path", () => {
  beforeEach(() => {
    mockedExtract.mockClear();
  });

  it("skips lines that cannot contain a command payload", () => {
    const lines = [
      "plain stdout text",
      JSON.stringify({ type: "message_update", delta: "working" }),
      JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "command" } }),
      String.raw`{"type":"turn_end","message":{"role":"assistant","content":"comm\u0061nd"}}`,
    ];

    for (const line of lines) {
      expect(canLineContainRuntimeCommand("codex_local", line)).toBe(false);
      expect(extractRuntimeCommand("codex_local", line)).toBeNull();
    }
    expect(mockedExtract).not.toHaveBeenCalled();
  });

  it("preserves Rust extraction for command-shaped lines", () => {
    const line = JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "ls -R /tmp" } });
    expect(extractRuntimeCommand("codex_local", line)).toBe("extracted-command");
    expect(mockedExtract).toHaveBeenCalledWith("codex_local", line);
  });

  it("preserves Rust extraction for escaped command keys and hermes shell markers", () => {
    const escapedKeyLine = String.raw`{"type":"item.started","item":{"type":"command_execution","comm\u0061nd":"ls -R /tmp"}}`;
    expect(extractRuntimeCommand("codex_local", escapedKeyLine)).toBe("extracted-command");
    expect(extractRuntimeCommand("hermes_local", "┊ 💻 $ ls -R /tmp")).toBe("extracted-command");
    expect(mockedExtract).toHaveBeenCalledTimes(2);
  });
});
