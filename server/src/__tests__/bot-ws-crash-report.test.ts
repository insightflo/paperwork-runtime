import { afterEach, describe, expect, it } from "vitest";
import type { LiveEvent } from "@paperwork/shared";
import {
  endpointFrameSchema, handleEndpointErrorReportFrame, type ErrorReportQuota, type LinkErrorReportFrame,
} from "../realtime/bot-ws-protocol.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

const COMPANY = "co-crash-1";
const SCOPE = { companyId: COMPANY, deviceId: "dev-crash-1" };
const base = { type: "link.error_report", code: "crash", category: "unhandled_panic", summary: "service ended after panic" };

const events: LiveEvent[] = [];
const unsubscribe = subscribeCompanyLiveEvents(COMPANY, (event) => events.push(event));
afterEach(() => { events.length = 0; });

function ingest(overrides: Record<string, unknown> = {}, opts: { quotas?: Map<string, ErrorReportQuota>; rawBytes?: number } = {}) {
  const parsed = endpointFrameSchema.parse({ ...base, ...overrides }) as LinkErrorReportFrame;
  const sent: Array<Record<string, unknown>> = [];
  handleEndpointErrorReportFrame({
    frame: parsed, rawBytes: opts.rawBytes ?? 200, scope: SCOPE, quotas: opts.quotas ?? new Map(), quotaKey: "sock",
    send: (data) => sent.push(JSON.parse(data) as Record<string, unknown>),
  });
  return { sent, event: events.find((e) => (e.type as string) === "endpoint.crash_reported") };
}
const payload = (event: LiveEvent | undefined) => (event?.payload ?? {}) as Record<string, unknown>;

describe("link.error_report schema", () => {
  it("accepts bounded consecutiveCount and uptimeSeconds", () => {
    expect(endpointFrameSchema.safeParse({ ...base, consecutiveCount: 1, uptimeSeconds: 0 }).success).toBe(true);
    expect(endpointFrameSchema.safeParse({ ...base, consecutiveCount: 10_000, uptimeSeconds: 1_000_000_000 }).success).toBe(true);
  });

  it.each([
    { consecutiveCount: 0 }, { consecutiveCount: 10_001 }, { consecutiveCount: 1.5 },
    { uptimeSeconds: -1 }, { uptimeSeconds: 1_000_000_001 }, { uptimeSeconds: 2.5 },
  ])("rejects out-of-range %o", (extra) => {
    expect(endpointFrameSchema.safeParse({ ...base, ...extra }).success).toBe(false);
  });

  it("still rejects unknown keys", () => {
    expect(endpointFrameSchema.safeParse({ ...base, stack: "x" }).success).toBe(false);
  });
});

describe("endpoint.crash_reported event", () => {
  it("publishes a company-scoped telemetry event and acks the device", () => {
    const { sent, event } = ingest({ consecutiveCount: 3, uptimeSeconds: 5321 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "link.error_report.ack", ok: true });
    expect(event?.companyId).toBe(COMPANY);
    expect(payload(event)).toEqual({
      deviceId: SCOPE.deviceId, code: "crash", reason: "unhandled_panic",
      summary: "service ended after panic", consecutiveCount: 3, uptimeSeconds: 5321,
    });
  });

  it("omits optional counters that the device did not send", () => {
    const body = payload(ingest().event);
    expect(body).not.toHaveProperty("consecutiveCount");
    expect(body).not.toHaveProperty("uptimeSeconds");
  });

  it("clamps unknown code and reason to link_error", () => {
    const body = payload(ingest({ code: "kernel_oops", category: "weird_reason" }).event);
    expect(body.code).toBe("link_error");
    expect(body.reason).toBe("link_error");
  });

  it("keeps allowlisted codes and prefers an explicit reason over category", () => {
    const body = payload(ingest({ code: "wss_reconnect", category: "transport", reason: "unclean_exit" }).event);
    expect(body.code).toBe("wss_reconnect");
    expect(body.reason).toBe("unclean_exit");
  });

  it("strips HTML and control characters from the summary", () => {
    const summary = payload(ingest({ summary: "<script>alert(1)</script>boom\u0000\u0007\nnext<b>line</b>" }).event).summary as string;
    expect(summary).not.toMatch(/[<>]/);
    expect(summary).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(summary).toContain("boom");
    expect(summary).toContain("line");
  });

  it("redacts secret-shaped text in the summary", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwx";
    const summary = payload(ingest({ summary: `token leak ${secret} Bearer abcdefghijklmnop1234` }).event).summary as string;
    expect(summary).not.toContain(secret);
    expect(summary).not.toContain("abcdefghijklmnop1234");
  });

  it("clamps the summary to 160 characters", () => {
    const summary = payload(ingest({ summary: "word ".repeat(80).trim() }).event).summary as string;
    expect(summary.length).toBeLessThanOrEqual(160);
    expect(summary.length).toBeGreaterThan(100);
  });

  it("rejects oversized reports without publishing", () => {
    const { sent, event } = ingest({}, { rawBytes: 513 });
    expect(sent).toEqual([{ type: "error", code: "error_report_too_large" }]);
    expect(event).toBeUndefined();
  });

  it("throttles after ten reports per window and publishes no extra events", () => {
    const quotas = new Map<string, ErrorReportQuota>();
    const replies = Array.from({ length: 12 }, () => ingest({}, { quotas }).sent[0]);
    expect(replies.slice(0, 10).every((r) => r?.throttled === undefined)).toBe(true);
    expect(replies.slice(10).every((r) => r?.throttled === true)).toBe(true);
    expect(events.filter((e) => (e.type as string) === "endpoint.crash_reported")).toHaveLength(10);
  });
});

it("cleans up the live-event subscription", () => {
  unsubscribe();
  expect(ingest().event).toBeUndefined();
});
