import { afterEach, describe, expect, it, vi } from "vitest";
import paperclipToolOutputBudget, {
  budgetToolResultPayload,
  capUtf8Text,
  resolvePiToolOutputBudgets,
} from "./tool-output-budget-extension.js";

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

type ToolResultHandler = (event: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;

function createToolResultHarness(): ToolResultHandler {
  let handler: ToolResultHandler | undefined;
  const pi = {
    on: (_eventName: "tool_result", registered: ToolResultHandler) => {
      handler = registered;
    },
  };
  paperclipToolOutputBudget(pi as unknown as Parameters<typeof paperclipToolOutputBudget>[0]);
  if (!handler) throw new Error("tool_result handler was not registered");
  return handler;
}

function textEvent(text: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    ...overrides,
  };
}

function largeText(seed: string, bytes = 300): string {
  return seed.repeat(Math.ceil(bytes / byteLength(seed))).slice(0, bytes);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("pi tool output byte budgets", () => {
  it("defaults text and structured output budgets to 6KB", () => {
    const budgets = resolvePiToolOutputBudgets({});

    expect(budgets.textBytes).toBe(6_000);
    expect(budgets.structuredTextBytes).toBe(6_000);

    const patch = budgetToolResultPayload(
      { content: [{ type: "text", text: "x".repeat(6_500) }] },
      budgets,
    );
    const content = patch?.content as Array<{ text: string }>;
    expect(byteLength(content[0].text)).toBeLessThanOrEqual(6_000);
  });

  it.each([
    ["12000", 12_000],
    ["4000", 4_000],
  ])("keeps the %s byte env override", (raw, expected) => {
    const budgets = resolvePiToolOutputBudgets({
      PAPERCLIP_PI_TOOL_OUTPUT_MAX_BYTES: raw,
      PAPERCLIP_PI_TOOL_STRUCTURED_TEXT_MAX_BYTES: raw,
    });

    expect(budgets.textBytes).toBe(expected);
    expect(budgets.structuredTextBytes).toBe(expected);
  });

  it("does not split UTF-8 multi-byte characters when applying the byte cap", () => {
    const capped = capUtf8Text(`head-${"😀".repeat(200)}-tail`, 300);

    expect(capped.truncated).toBe(true);
    expect(byteLength(capped.text)).toBeLessThanOrEqual(300);
    expect(Buffer.from(capped.text, "utf8").toString("utf8")).toBe(capped.text);
  });
});

describe("pi exact-duplicate tool output memoization", () => {
  it("keeps the first large result intact and replaces the exact duplicate", async () => {
    const handler = createToolResultHarness();
    const text = largeText("repeatable-read-output-");

    expect(await handler(textEvent(text))).toBeUndefined();

    const duplicate = await handler(textEvent(text));
    const content = duplicate?.content as Array<{ type: string; text: string }>;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("duplicate of earlier read result");
    expect(content[0].text).toContain("identical bytes omitted");
    expect(byteLength(content[0].text)).toBeLessThanOrEqual(160);
  });

  it("does not deduplicate outputs that merely share a prefix", async () => {
    const handler = createToolResultHarness();
    const prefix = largeText("shared-prefix-");

    expect(await handler(textEvent(`${prefix}-first`))).toBeUndefined();
    expect(await handler(textEvent(`${prefix}-second`))).toBeUndefined();
  });

  it("does not deduplicate error results", async () => {
    const handler = createToolResultHarness();
    const text = largeText("same-error-output-");
    const event = textEvent(text, { isError: true });

    expect(await handler(event)).toBeUndefined();
    expect(await handler(event)).toBeUndefined();
  });

  it("does not deduplicate identical text when structuredContent differs", async () => {
    const handler = createToolResultHarness();
    const text = largeText("structured-output-text-");

    expect(await handler(textEvent(text, { structuredContent: { output: "first" } }))).toBeUndefined();
    expect(await handler(textEvent(text, { structuredContent: { output: "second" } }))).toBeUndefined();
  });

  it("deduplicates only when text and structuredContent are both identical", async () => {
    const handler = createToolResultHarness();
    const text = largeText("structured-duplicate-text-");
    const event = textEvent(text, { structuredContent: { output: "same" } });

    expect(await handler(event)).toBeUndefined();
    const duplicate = await handler(event);
    const content = duplicate?.content as Array<{ text: string }>;
    expect(content[0].text).toContain("duplicate of earlier read result");
  });

  it("does not deduplicate trivial outputs smaller than 256 bytes", async () => {
    const handler = createToolResultHarness();
    const text = "tiny-ack";

    expect(await handler(textEvent(text))).toBeUndefined();
    expect(await handler(textEvent(text))).toBeUndefined();
  });

  it.each(["0", "false"])("disables deduplication with PAPERCLIP_PI_TOOL_OUTPUT_DEDUP=%s", async (value) => {
    vi.stubEnv("PAPERCLIP_PI_TOOL_OUTPUT_DEDUP", value);
    const handler = createToolResultHarness();
    const text = largeText("dedup-disabled-output-");

    expect(await handler(textEvent(text))).toBeUndefined();
    expect(await handler(textEvent(text))).toBeUndefined();
  });
});
