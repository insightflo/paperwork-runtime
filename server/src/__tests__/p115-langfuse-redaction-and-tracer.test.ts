import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import {
  deriveSpanId,
  deriveTraceId,
  getObservabilityExporter,
  redactAndCapField,
  SECRET_ORIGIN_REDACTED_MARKER,
  toUnixNanoString,
} from "../lib/observability/index.js";
import { withSpan } from "../lib/tracer.js";

const ENV_KEYS = [
  "PAPERWORK_LANGFUSE_ENABLED",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LANGFUSE_BASE_URL",
  "PAPERWORK_LANGFUSE_CAPTURE_CONTENT",
] as const;

const savedEnv: Record<string, string | undefined> = {};

describe("P1-15 redaction, UTF-8 byte cap, deterministic IDs, and tracer bridge", () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  it("scrubs secret keys, JWTs, bearer tokens, base64 blobs, and literal LANGFUSE_SECRET_KEY", () => {
    process.env.LANGFUSE_SECRET_KEY = "sk-lf-literal-secret-98765";
    const fakeJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyMTIzNDU2In0", "signature_part_123456"].join(".");
    const bigBase64 = "A".repeat(140) + "+/=";
    const input = {
      apiKey: "secret-api-key",
      authorization: "Bearer tok_abcdef123456",
      password: "my-password",
      nested: {
        jwt: fakeJwt,
        note: `Bearer bearer_token_xyz123 and ${process.env.LANGFUSE_SECRET_KEY} and data:image/png;base64,${bigBase64} raw=${bigBase64}`,
      },
    };

    const out = redactAndCapField(input)!;
    expect(out).not.toContain("secret-api-key");
    expect(out).not.toContain("tok_abcdef123456");
    expect(out).not.toContain("my-password");
    expect(out).not.toContain(fakeJwt);
    expect(out).not.toContain("bearer_token_xyz123");
    expect(out).not.toContain("sk-lf-literal-secret-98765");
    expect(out).toContain("[omitted:");
    expect(out).toContain("[base64-omitted:");
  });

  it("caps oversized multi-byte Korean/emoji text to <= 4096 UTF-8 bytes without broken surrogates", () => {
    const chunk = "한글테스트🚀";
    const big = chunk.repeat(800);
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(4096);

    const capped = redactAndCapField(big)!;
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(4096);
    expect(capped.endsWith("...[truncated]")).toBe(true);
    // Verify valid UTF-8 roundtrip (no replacement char introduced by truncation)
    expect(Buffer.from(capped, "utf8").toString("utf8")).toBe(capped);
    expect(capped.includes("\uFFFD")).toBe(false);
  });

  it("enforces hard secret originClass exclusion even when CAPTURE_CONTENT=1", () => {
    process.env.PAPERWORK_LANGFUSE_CAPTURE_CONTENT = "1";
    expect(redactAndCapField({ secretPayload: "sensitive" }, { originClass: "secret" })).toBe(
      SECRET_ORIGIN_REDACTED_MARKER,
    );
    expect(redactAndCapField("plain secret", { secretBlocked: true })).toBe(
      SECRET_ORIGIN_REDACTED_MARKER,
    );
  });

  it("derives non-zero deterministic W3C IDs and exact BigInt Unix nanosecond timestamps", () => {
    const t1 = deriveTraceId("wf-run-1");
    const t2 = deriveTraceId("wf-run-1");
    const s1 = deriveSpanId("step:sr-1");
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^[0-9a-f]{32}$/);
    expect(s1).toMatch(/^[0-9a-f]{16}$/);
    expect(/^0+$/.test(t1)).toBe(false);
    expect(/^0+$/.test(s1)).toBe(false);
    expect(toUnixNanoString(1_733_300_000_123)).toBe("1733300000123000000");
    expect(toUnixNanoString(new Date(1_733_300_000_456))).toBe("1733300000456000000");
  });

  it("bridges tracer.ts withSpan when enabled and stays pure pass-through when disabled", async () => {
    const exporter = getObservabilityExporter();
    const enqueueSpy = vi.spyOn(exporter, "enqueueSpan").mockImplementation(() => {});

    const resOff = await withSpan("test.disabled", { "paperwork.k": "v" }, async (span) => {
      span.setAttribute("extra", 1);
      return 42;
    });
    expect(resOff).toBe(42);
    expect(enqueueSpy).not.toHaveBeenCalled();

    process.env.PAPERWORK_LANGFUSE_ENABLED = "1";
    process.env.LANGFUSE_PUBLIC_KEY = "pk-test";
    process.env.LANGFUSE_SECRET_KEY = "sk-test";
    process.env.LANGFUSE_BASE_URL = "http://127.0.0.1:3000";

    const resOn = await withSpan("worktree.checkAction", { "paperwork.workflow_run_id": "wf-9" }, async (span) => {
      span.setAttribute("worktree.rule_count", 3);
      return "ok";
    });
    expect(resOn).toBe("ok");
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    const emitted = enqueueSpy.mock.calls[0][0];
    expect(emitted.traceId).toBe(deriveTraceId("wf-9"));
    expect(emitted.name).toBe("worktree.checkAction");
    expect(emitted.attributes["worktree.rule_count"]).toBe(3);
    expect(emitted.statusCode).toBe(1);

    await expect(
      withSpan("worktree.fail", {}, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(enqueueSpy).toHaveBeenCalledTimes(2);
    expect(enqueueSpy.mock.calls[1][0].statusCode).toBe(2);
    expect(enqueueSpy.mock.calls[1][0].statusMessage).toContain("boom");
  });
});
