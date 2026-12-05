import { describe, expect, it, vi } from "vitest";
import {
  createPiRunHarnessExtension,
  resolvePiRunHarnessExtensionPath,
  shouldEnablePiRunHarness,
  type PiHarnessExtensionApi,
  type PiToolDefinition,
  type PiToolResultEvent,
  type PiToolResultOverride,
} from "./run-harness-extension.js";

function createFakePiApi() {
  const tools = new Map<string, PiToolDefinition>();
  const handlers: Array<(event: PiToolResultEvent, ctx?: unknown) => Promise<PiToolResultOverride | undefined>> = [];
  const api: PiHarnessExtensionApi = {
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    on(eventName, handler) {
      if (eventName === "tool_result") handlers.push(handler);
      return () => {};
    },
  };
  return { api, tools, handlers };
}

const baseEnv = {
  PAPERWORK_RUN_HARNESS_ENABLED: "1",
  PAPERWORK_RUN_HARNESS_DEPTH: "0",
  PAPERCLIP_RUN_ID: "run-123",
  PAPERCLIP_API_BASE_URL: "http://127.0.0.1:3100/api",
  PAPERCLIP_API_KEY: "secret-jwt",
};

describe("run-harness-extension activation guard & path", () => {
  it("resolves run-harness-extension path under pi-local server", () => {
    expect(resolvePiRunHarnessExtensionPath()).toMatch(/run-harness-extension\.(ts|js)$/);
  });

  it("enables only at depth 0 with enabled flag and run credentials", () => {
    expect(shouldEnablePiRunHarness(baseEnv)).toBe(true);
    expect(
      shouldEnablePiRunHarness({
        PAPERWORK_RUN_ID: "run-pw",
        PAPERWORK_API_URL: "http://127.0.0.1:3100",
        PAPERWORK_API_KEY: "pw-key",
      }),
    ).toBe(true);

    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERWORK_RUN_HARNESS_ENABLED: "0" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERWORK_RUN_HARNESS_ENABLED: "false" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERWORK_RUN_HARNESS_DEPTH: "1" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERWORK_RUN_HARNESS_DEPTH: "NaN" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERCLIP_RUN_ID: "" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERCLIP_API_BASE_URL: "" })).toBe(false);
    expect(shouldEnablePiRunHarness({ ...baseEnv, PAPERCLIP_API_KEY: "" })).toBe(false);
  });

  it("registers nothing at depth=1 or without credentials", () => {
    const fake = createFakePiApi();
    const registered = createPiRunHarnessExtension({
      env: { ...baseEnv, PAPERWORK_RUN_HARNESS_DEPTH: "1" },
    })(fake.api);
    expect(registered).toBe(false);
    expect(fake.tools.size).toBe(0);
    expect(fake.handlers).toHaveLength(0);
  });
});

describe("run-harness-extension tools & schemas", () => {
  it("registers harness_route and harness_fanout with strict plain JSON Schemas and prompt metadata", () => {
    const fake = createFakePiApi();
    const registered = createPiRunHarnessExtension({ env: baseEnv })(fake.api);
    expect(registered).toBe(true);
    expect(Array.from(fake.tools.keys())).toEqual(["harness_route", "harness_fanout"]);

    const routeTool = fake.tools.get("harness_route")!;
    expect(routeTool.executionMode).toBe("sequential");
    expect(routeTool.promptSnippet).toBeTruthy();
    expect(routeTool.promptGuidelines?.length).toBeGreaterThan(0);
    expect(routeTool.promptGuidelines?.join(" ")).toContain(">=8m");
    expect(routeTool.promptGuidelines?.join(" ")).toContain("estimatedMinutes");
    expect(routeTool.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["taskSummary"],
    });

    const fanoutTool = fake.tools.get("harness_fanout")!;
    expect(fanoutTool.executionMode).toBe("sequential");
    expect(fanoutTool.promptSnippet).toBeTruthy();
    expect(fanoutTool.promptGuidelines?.length).toBeGreaterThan(0);
    expect(fanoutTool.promptGuidelines?.join(" ")).toContain("continue_inline_sharp");
    expect(fanoutTool.promptGuidelines?.join(" ")).toContain("fallbackAction");
    expect(fanoutTool.promptGuidelines?.join(" ")).toContain("never spawn raw CLI subshells");
    expect(fanoutTool.parameters).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["slices"],
    });
    const slicesSchema = (fanoutTool.parameters.properties as Record<string, Record<string, unknown>>).slices;
    expect(slicesSchema).toMatchObject({ type: "array", minItems: 2, maxItems: 4 });
    expect(slicesSchema?.items).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "prompt"],
    });
    const sliceProps = (slicesSchema?.items as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(sliceProps.maxTurns).toMatchObject({ type: "integer", minimum: 1, maximum: 40 });
    expect(sliceProps.timeoutSec).toMatchObject({ type: "integer", minimum: 15, maximum: 480 });
  });

  it("executes harness_route and harness_fanout HTTP requests and handles failures fail-open", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ route: "split", maxSlices: 3 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: "overlapping_write_targets" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

    const fake = createFakePiApi();
    createPiRunHarnessExtension({
      env: {
        PAPERWORK_RUN_ID: "run/abc",
        PAPERWORK_API_URL: "http://127.0.0.1:3100/",
        PAPERWORK_API_KEY: "jwt-1",
      },
      fetch: fetchMock,
    })(fake.api);

    const routeRes = await fake.tools.get("harness_route")!.execute("call-1", { taskSummary: "split work" }, undefined);
    expect(routeRes.isError).toBeUndefined();
    expect(routeRes.details).toEqual({ route: "split", maxSlices: 3 });
    expect(JSON.parse(routeRes.content[0]!.text)).toEqual({ route: "split", maxSlices: 3 });

    const [routeUrl, routeInit] = fetchMock.mock.calls[0]!;
    expect(routeUrl).toBe("http://127.0.0.1:3100/api/heartbeat-runs/run%2Fabc/harness/route");
    expect(routeInit?.method).toBe("POST");
    expect(routeInit?.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer jwt-1",
      "X-Paperwork-Run-Id": "run/abc",
      "X-Paperwork-Harness-Depth": "0",
    });

    const fanoutErr = await fake.tools.get("harness_fanout")!.execute("call-2", { slices: [] }, undefined);
    expect(fanoutErr.isError).toBe(true);
    expect(fanoutErr.content[0]!.text).toContain("overlapping_write_targets");

    const networkErr = await fake.tools.get("harness_fanout")!.execute("call-3", { slices: [] }, undefined);
    expect(networkErr.isError).toBe(true);
    expect(networkErr.content[0]!.text).toContain("connect ECONNREFUSED");
  });
});

describe("run-harness-extension tool_result error streak nudge", () => {
  it("nudges at consecutiveErrors 2 and 5 while preserving structuredContent and resetting on success or harness call", async () => {
    const fake = createFakePiApi();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ route: "sharp" }), { status: 200 }),
    );
    createPiRunHarnessExtension({ env: baseEnv, fetch: fetchMock })(fake.api);
    const onToolResult = fake.handlers[0]!;
    const structured = { status: "failed", code: "E_TOOL" };

    expect(await onToolResult({ toolName: "bash", isError: true, content: [{ type: "text", text: "err1" }] })).toBeUndefined();

    const nudge2 = await onToolResult({
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "err2" }],
      structuredContent: structured,
      details: { exitCode: 1 },
    });
    expect(nudge2?.structuredContent).toEqual(structured);
    expect(nudge2?.details).toEqual({ exitCode: 1 });
    expect(nudge2?.isError).toBe(true);
    expect(nudge2?.content).toHaveLength(2);
    expect((nudge2?.content?.[1] as { text: string }).text).toContain("consecutiveErrors=2");

    expect(await onToolResult({ toolName: "bash", isError: true, content: [] })).toBeUndefined();
    expect(await onToolResult({ toolName: "bash", isError: true, content: [] })).toBeUndefined();

    const nudge5 = await onToolResult({ toolName: "read", isError: true, content: [{ type: "text", text: "err5" }] });
    expect((nudge5?.content?.[1] as { text: string }).text).toContain("consecutiveErrors=5");
    expect(nudge5).not.toHaveProperty("structuredContent");

    // Non-error tool result resets streak.
    expect(await onToolResult({ toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] })).toBeUndefined();
    expect(await onToolResult({ toolName: "bash", isError: true, content: [] })).toBeUndefined();
    const afterReset = await onToolResult({ toolName: "bash", isError: true, content: [] });
    expect((afterReset?.content?.[0] as { text: string }).text).toContain("consecutiveErrors=2");

    // Harness tool result is ignored for error counting and resets streak.
    expect(await onToolResult({ toolName: "harness_route", isError: true, content: [] })).toBeUndefined();
    expect(await onToolResult({ toolName: "bash", isError: true, content: [] })).toBeUndefined();
    const afterHarness = await onToolResult({ toolName: "bash", isError: true, content: [] });
    expect((afterHarness?.content?.[0] as { text: string }).text).toContain("consecutiveErrors=2");
  });
});
