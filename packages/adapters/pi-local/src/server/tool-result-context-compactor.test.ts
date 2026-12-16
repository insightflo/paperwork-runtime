import { afterEach, describe, expect, it, vi } from "vitest";
import paperclipToolOutputBudget from "./tool-output-budget-extension.js";
import {
  compactToolResultMessages,
  resolveProgressiveCompactConfig,
} from "./tool-result-context-compactor.js";

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");
const spillLine = "[Paperwork spill: id=sp_abc123, bytes=5000, lines=40. Use read_spill(id, offsetLine, limitLines, query?) to inspect omitted content.]";

function toolResult(index: number, text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "toolResult",
    toolCallId: `call-${index}`,
    toolName: index === 0 ? "target-tool" : `tool-${index}`,
    content: [{ type: "text", text }],
    isError: false,
    ...overrides,
  };
}

function textOf(message: unknown): string {
  const content = (message as Record<string, unknown>).content;
  return Array.isArray(content) ? String((content[0] as Record<string, unknown>).text ?? "") : "";
}

function compactOptions(overrides: Record<string, unknown> = {}) {
  return { keepRecent: 3, triggerTotalBytes: 100, bucketSize: 1, tier1MaxBytes: 100, tier2MaxBytes: 100, ...overrides };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("progressive tool-result context compactor", () => {
  it("exposes the progressive defaults and disables compaction with PAPERWORK_PI_PROGRESSIVE_COMPACT=0", () => {
    expect(resolveProgressiveCompactConfig({})).toEqual({
      enabled: true,
      keepRecent: 3,
      triggerTotalBytes: 24_000,
      bucketSize: 4,
      tier1MaxBytes: 1_500,
      tier2MaxBytes: 400,
    });
    expect(resolveProgressiveCompactConfig({ PAPERWORK_PI_PROGRESSIVE_COMPACT: "0" }).enabled).toBe(false);

    const messages = Array.from({ length: 8 }, (_, index) => toolResult(index, "x".repeat(500)));
    const result = compactToolResultMessages(messages, compactOptions({
      env: { PAPERWORK_PI_PROGRESSIVE_COMPACT: "0" },
    }));
    expect(result).toEqual({ messages, compactedCount: 0, bytesSaved: 0 });
    expect(result.messages).toBe(messages);
  });

  it("is a no-op below triggerTotalBytes so the KV-cache prefix remains byte-identical", () => {
    const messages: unknown[] = [
      { role: "user", content: "question" },
      ...Array.from({ length: 6 }, (_, index) => toolResult(index, "x".repeat(100))),
      { role: "assistant", content: "answer" },
    ];

    const result = compactToolResultMessages(messages, compactOptions({ triggerTotalBytes: 700 }));
    expect(result.messages).toBe(messages);
    expect(result.compactedCount).toBe(0);
    expect(result.bytesSaved).toBe(0);
  });

  it("uses a bucketed boundary that keeps the compacted prefix stable across turns", () => {
    const make = (count: number) => Array.from({ length: count }, (_, index) => toolResult(index, "x".repeat(500)));
    const options = compactOptions({ triggerTotalBytes: 4_000, bucketSize: 4 });
    const compacted13 = compactToolResultMessages(make(13), options);
    const compacted14 = compactToolResultMessages(make(14), options);
    const compacted15 = compactToolResultMessages(make(15), options);

    expect(compacted13.compactedCount).toBe(8);
    expect(compacted14.compactedCount).toBe(8);
    for (let index = 0; index < 8; index += 1) {
      expect(compacted14.messages[index]).toEqual(compacted13.messages[index]);
    }
    expect(textOf(compacted14.messages[8])).toBe("x".repeat(500));
    expect(compacted15.compactedCount).toBe(12);
  });

  it("compacts tier-1 distance 4..8 text to a bounded preview and preserves the spill handle", () => {
    const structuredContent = { output: "kept" };
    const text = `first line\n${"a".repeat(500)}\n${spillLine}\n${"z".repeat(500)}`;
    const messages = [
      toolResult(0, text, { structuredContent }),
      toolResult(1, "newer-1"),
      toolResult(2, "newer-2"),
      toolResult(3, "newest"),
    ];

    const result = compactToolResultMessages(messages, compactOptions({ tier1MaxBytes: 200 }));
    const compacted = result.messages[0] as Record<string, unknown>;
    const compactedText = textOf(compacted);
    expect(result.compactedCount).toBe(1);
    expect(compacted.toolCallId).toBe("call-0");
    expect(compacted.structuredContent).toBe(structuredContent);
    expect(compactedText).toContain("first line");
    expect(compactedText).toContain(spillLine);
    expect(compactedText).not.toContain("z".repeat(100));
    expect(byteLength(compactedText)).toBeLessThanOrEqual(200);
  });

  it("collapses tier-2 distance >8 non-error results to a one-line stub with the spill id", () => {
    const structuredContent = { rows: [1, 2, 3] };
    const text = `${"x".repeat(450)}\n${spillLine}`;
    const messages = [
      toolResult(0, text, { structuredContent }),
      ...Array.from({ length: 8 }, (_, index) => toolResult(index + 1, `newer-${index}`)),
    ];

    const result = compactToolResultMessages(messages, compactOptions());
    const compacted = result.messages[0] as Record<string, unknown>;
    expect(textOf(compacted)).toBe(`[compacted target-tool result (${byteLength(text)}B); spill=sp_abc123]`);
    expect(compacted.toolCallId).toBe("call-0");
    expect(compacted.structuredContent).toBe(structuredContent);
  });

  it("preserves the first error line up to 240 bytes plus the spill handle in tier 2", () => {
    const firstLine = "E".repeat(300);
    const text = `${firstLine}\nstack details\n${spillLine}`;
    const messages = [
      toolResult(0, text, { isError: true }),
      ...Array.from({ length: 8 }, (_, index) => toolResult(index + 1, `newer-${index}`)),
    ];

    const result = compactToolResultMessages(messages, compactOptions());
    const lines = textOf(result.messages[0]).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("E".repeat(240));
    expect(lines[1]).toBe(spillLine);
  });

  it("never touches the newest three tool results or non-toolResult messages and preserves order", () => {
    const user = { role: "user", content: "unchanged" };
    const messages: unknown[] = [
      toolResult(0, "x".repeat(500)),
      user,
      toolResult(1, "y".repeat(500)),
      toolResult(2, "z".repeat(500)),
      toolResult(3, "w".repeat(500)),
    ];

    const result = compactToolResultMessages(messages, compactOptions());
    expect(result.messages[1]).toBe(user);
    expect(result.messages[2]).toBe(messages[2]);
    expect(result.messages[3]).toBe(messages[3]);
    expect(result.messages[4]).toBe(messages[4]);
    expect(result.messages.map((message) => (message as Record<string, unknown>).role)).toEqual([
      "toolResult", "user", "toolResult", "toolResult", "toolResult",
    ]);
  });

  it("is idempotent: a second pass produces identical output and zero additional savings", () => {
    const messages = Array.from({ length: 9 }, (_, index) => toolResult(index, "x".repeat(500)));
    const first = compactToolResultMessages(messages, compactOptions());
    const second = compactToolResultMessages(first.messages, compactOptions());

    expect(first.compactedCount).toBeGreaterThan(0);
    expect(second.messages).toBe(first.messages);
    expect(second.compactedCount).toBe(0);
    expect(second.bytesSaved).toBe(0);
    expect(second.messages).toEqual(first.messages);
  });
});

describe("paperclipToolOutputBudget context wiring", () => {
  function captureContextHandler() {
    vi.stubEnv("PAPERWORK_PI_SPILL_DIR", "");
    let handler: ((event: { messages: unknown[] }) => { messages: unknown[] } | undefined) | undefined;
    const pi = {
      on(eventName: string, registered: unknown) {
        if (eventName === "context") handler = registered as typeof handler;
      },
    };
    paperclipToolOutputBudget(pi as unknown as Parameters<typeof paperclipToolOutputBudget>[0]);
    if (!handler) throw new Error("context handler was not registered");
    return handler;
  }

  it("returns compacted messages only when compaction is triggered", () => {
    const handler = captureContextHandler();
    const large = Array.from({ length: 7 }, (_, index) => toolResult(index, "x".repeat(5_000)));
    const compacted = handler({ messages: large });

    expect(compacted).toBeDefined();
    expect(compacted?.messages).not.toBe(large);
    expect(byteLength(textOf(compacted?.messages[0]))).toBeLessThanOrEqual(1_500);
    expect(textOf(compacted?.messages[6])).toBe("x".repeat(5_000));

    const small = Array.from({ length: 4 }, (_, index) => toolResult(index, "small"));
    expect(handler({ messages: small })).toBeUndefined();
  });
});
