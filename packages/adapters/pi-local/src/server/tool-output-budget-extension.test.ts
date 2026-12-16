import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import paperclipToolOutputBudget, {
  budgetToolResultPayload,
  capUtf8Text,
  resolvePiToolOutputBudgets,
} from "./tool-output-budget-extension.js";
import { cleanupSpillDirectory, createSpillDirectory } from "./tool-output-spill-store.js";

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

type ToolResultHandler = (event: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
type ReadSpillTool = {
  name: string;
  execute(toolCallId: string, params: Record<string, unknown>): Promise<{ content: Array<{ text: string }>; isError: boolean }>;
};

function createToolResultHarness() {
  let handler: ToolResultHandler | undefined;
  let shutdown: (() => void) | undefined;
  const tools = new Map<string, ReadSpillTool>();
  const pi = {
    on(eventName: string, registered: unknown) {
      if (eventName === "tool_result") handler = registered as ToolResultHandler;
      if (eventName === "session_shutdown") shutdown = registered as () => void;
    },
    registerTool(definition: ReadSpillTool) {
      tools.set(definition.name, definition);
    },
  };
  paperclipToolOutputBudget(pi as unknown as Parameters<typeof paperclipToolOutputBudget>[0]);
  if (!handler) throw new Error("tool_result handler was not registered");
  return { handler, tools, shutdown };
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

const spillDirs: string[] = [];

function useSpillDir(): string {
  const dir = createSpillDirectory();
  spillDirs.push(dir);
  vi.stubEnv("PAPERWORK_PI_SPILL_DIR", dir);
  vi.stubEnv("PAPERWORK_PI_TOOL_SPILL", "1");
  return dir;
}

function patchText(patch: Record<string, unknown> | undefined): string {
  return ((patch?.content as Array<{ text?: string }> | undefined)?.[0]?.text) ?? "";
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of spillDirs.splice(0)) cleanupSpillDirectory(dir);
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
    const { handler } = createToolResultHarness();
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
    const { handler } = createToolResultHarness();
    const prefix = largeText("shared-prefix-");

    expect(await handler(textEvent(`${prefix}-first`))).toBeUndefined();
    expect(await handler(textEvent(`${prefix}-second`))).toBeUndefined();
  });

  it("does not deduplicate error results", async () => {
    const { handler } = createToolResultHarness();
    const text = largeText("same-error-output-");
    const event = textEvent(text, { isError: true });

    expect(await handler(event)).toBeUndefined();
    expect(await handler(event)).toBeUndefined();
  });

  it("does not deduplicate identical text when structuredContent differs", async () => {
    const { handler } = createToolResultHarness();
    const text = largeText("structured-output-text-");

    expect(await handler(textEvent(text, { structuredContent: { output: "first" } }))).toBeUndefined();
    expect(await handler(textEvent(text, { structuredContent: { output: "second" } }))).toBeUndefined();
  });

  it("deduplicates only when text and structuredContent are both identical", async () => {
    const { handler } = createToolResultHarness();
    const text = largeText("structured-duplicate-text-");
    const event = textEvent(text, { structuredContent: { output: "same" } });

    expect(await handler(event)).toBeUndefined();
    const duplicate = await handler(event);
    const content = duplicate?.content as Array<{ text: string }>;
    expect(content[0].text).toContain("duplicate of earlier read result");
  });

  it("does not deduplicate trivial outputs smaller than 256 bytes", async () => {
    const { handler } = createToolResultHarness();
    const text = "tiny-ack";

    expect(await handler(textEvent(text))).toBeUndefined();
    expect(await handler(textEvent(text))).toBeUndefined();
  });

  it.each(["0", "false"])("disables deduplication with PAPERCLIP_PI_TOOL_OUTPUT_DEDUP=%s", async (value) => {
    vi.stubEnv("PAPERCLIP_PI_TOOL_OUTPUT_DEDUP", value);
    const { handler } = createToolResultHarness();
    const text = largeText("dedup-disabled-output-");

    expect(await handler(textEvent(text))).toBeUndefined();
    expect(await handler(textEvent(text))).toBeUndefined();
  });
});

describe("pi tool output spill integration", () => {
  it("spills oversized text before capping and preserves structuredContent/details.fullOutputPath", async () => {
    const dir = useSpillDir();
    const { handler, shutdown } = createToolResultHarness();
    const details = { fullOutputPath: "/tmp/full-output.log" };
    const structuredContent = { output: "preserved" };
    const patch = await handler(textEvent(largeText("oversized-", 6_500), { structuredContent, details }));
    const text = patchText(patch);

    expect(text).toContain("[Paperwork output budget:");
    expect(text).toContain("[Paperwork spill: id=sp_");
    expect(byteLength(text)).toBeLessThanOrEqual(6_000);
    expect(patch?.structuredContent).toEqual(structuredContent);
    expect((patch?.details as typeof details).fullOutputPath).toBe(details.fullOutputPath);
    expect(existsSync(dir)).toBe(true);
    shutdown?.();
    expect(existsSync(dir)).toBe(false);
  });

  it("roundtrips spilled content through the registered read_spill tool", async () => {
    useSpillDir();
    const { handler, tools } = createToolResultHarness();
    const raw = `head-${"x".repeat(6_500)}-tail`;
    const text = patchText(await handler(textEvent(raw)));
    const id = text.match(/id=(sp_[a-f0-9]{16})/)?.[1] ?? "";
    const read = await tools.get("read_spill")?.execute("call", { id, maxBytes: 16_384 });

    expect(id).toMatch(/^sp_/);
    expect(read?.isError).toBe(false);
    expect(read?.content[0].text).toBe(raw);
  });

  it("preserves duplicateFingerprint dedup with deterministic spill ids", async () => {
    useSpillDir();
    const { handler } = createToolResultHarness();
    const raw = largeText("dedup-spill-", 6_500);

    expect(patchText(await handler(textEvent(raw)))).toContain("[Paperwork spill:");
    expect(patchText(await handler(textEvent(raw)))).toContain("duplicate of earlier read result");
  });

  it("keeps spilling when legacy pi mocks omit registerTool", async () => {
    useSpillDir();
    let handler: ToolResultHandler | undefined;
    const pi = { on: (eventName: string, fn: unknown) => {
      if (eventName === "tool_result") handler = fn as ToolResultHandler;
    } };

    expect(() => paperclipToolOutputBudget(pi as unknown as Parameters<typeof paperclipToolOutputBudget>[0])).not.toThrow();
    expect(patchText(await handler!(textEvent(largeText("legacy-spill-", 6_500))))).toContain("[Paperwork spill:");
  });
});

describe("pi tool result details byte cap", () => {
  it("defaults detailsTextBytes to 2KB and prioritizes PAPERWORK_* over PAPERCLIP_*", () => {
    expect(resolvePiToolOutputBudgets({}).detailsTextBytes).toBe(2_000);
    expect(resolvePiToolOutputBudgets({
      PAPERWORK_PI_TOOL_DETAILS_MAX_BYTES: "1500",
      PAPERCLIP_PI_TOOL_DETAILS_MAX_BYTES: "3000",
    }).detailsTextBytes).toBe(1_500);
    expect(resolvePiToolOutputBudgets({
      PAPERCLIP_PI_TOOL_DETAILS_MAX_BYTES: "2500",
    }).detailsTextBytes).toBe(2_500);
  });

  it("caps 51KB details.truncation.content while preserving fullOutputPath and scalar counts", () => {
    const fullOutputPath = "/tmp/paperwork/full-output-12345.log";
    const patch = budgetToolResultPayload({
      content: [{ type: "text", text: "short summary" }],
      details: {
        fullOutputPath,
        truncation: {
          content: "z".repeat(52_000),
          truncated: false,
          truncatedBy: "bytes",
          totalLines: 900,
          totalBytes: 52_000,
          outputLines: 120,
          outputBytes: 51_200,
          maxLines: 2000,
          maxBytes: 51200,
          lastLinePartial: false,
          firstLineExceedsLimit: false,
        },
      },
    });

    expect(patch).not.toBeNull();
    expect(patch?.content).toBeUndefined();
    const details = patch?.details as {
      fullOutputPath: string;
      truncation: Record<string, unknown>;
    };
    expect(details.fullOutputPath).toBe(fullOutputPath);
    expect(byteLength(String(details.truncation.content))).toBeLessThanOrEqual(2_000);
    expect(details.truncation.truncated).toBe(true);
    expect(details.truncation.truncatedBy).toBe("bytes");
    expect(details.truncation.totalLines).toBe(900);
    expect(details.truncation.totalBytes).toBe(52_000);
    expect(details.truncation.outputLines).toBe(120);
    expect(details.truncation.outputBytes).toBe(51_200);
  });

  it("caps 50KB edit diff/patch strings while preserving firstChangedLine and caps details on duplicate hit", async () => {
    const { handler } = createToolResultHarness();
    const text = largeText("same-edit-output-");
    const bigDetails = {
      diff: "+".repeat(50_000),
      patch: "-".repeat(50_000),
      firstChangedLine: 42,
    };

    const first = await handler(textEvent(text, { details: bigDetails }));
    const firstDetails = first?.details as { diff: string; patch: string; firstChangedLine: number };
    expect(byteLength(firstDetails.diff)).toBeLessThanOrEqual(2_000);
    expect(byteLength(firstDetails.patch)).toBeLessThanOrEqual(2_000);
    expect(firstDetails.firstChangedLine).toBe(42);

    const dup = await handler(textEvent(text, { details: bigDetails }));
    const dupDetails = dup?.details as { diff: string; patch: string; firstChangedLine: number };
    expect(byteLength(dupDetails.diff)).toBeLessThanOrEqual(2_000);
    expect(byteLength(dupDetails.patch)).toBeLessThanOrEqual(2_000);
    expect(dupDetails.firstChangedLine).toBe(42);
  });
});
