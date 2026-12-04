import { afterEach, describe, expect, it } from "vitest";
import {
  clearRegisteredRuntimeSecretsForTests,
  redactBeforeTruncate,
  redactEmbeddedJson,
  redactSensitiveText,
  registerRuntimeSecrets,
} from "./secret-redactor.js";

afterEach(() => {
  clearRegisteredRuntimeSecretsForTests();
});

describe("secret-redactor", () => {
  it("redacts registered secrets across raw, URL-encoded, and JSON-escaped variants", () => {
    const raw = "pwk_secret/alpha+beta=1";
    registerRuntimeSecrets([raw]);

    expect(redactSensitiveText(`token=${raw}`)).toBe("token=[redacted]");
    expect(redactSensitiveText(`encoded=${encodeURIComponent(raw)}`)).toBe("encoded=[redacted]");
    expect(redactSensitiveText(`escaped="${JSON.stringify(raw).slice(1, -1)}"`)).toBe(
      'escaped="[redacted]"',
    );
  });

  it("preserves URL path when registered host matches and expands token tail in auth headers", () => {
    registerRuntimeSecrets(["acme-corp.internal", "abc12345"]);

    expect(redactSensitiveText("GET https://acme-corp.internal/v1/runs?ok=1")).toBe(
      "GET https://[redacted]/v1/runs?ok=1",
    );
    expect(redactSensitiveText("Authorization: abc12345_extra_tail")).toBe(
      "Authorization: [redacted]",
    );
  });

  it("handles closed and unclosed PEM private key blocks fail-closed", () => {
    const closed = "start\n-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----\nend";
    expect(redactSensitiveText(closed)).toBe("start\n[redacted]\nend");

    const unclosed = "ERROR request failed: -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK";
    expect(redactSensitiveText(unclosed)).toBe("ERROR request failed: [unscanned]");
  });

  it("masks JWTs, vendor tokens, URL userinfo, query params, and optional emails", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3OCJ9", "sig_value_999"].join(".");
    expect(redactSensitiveText(`tok=${jwt} url=https://user:pass@ex.com?code=1234abcd90`)).toBe(
      "tok=[redacted] url=https://[redacted]@ex.com?code=[redacted]",
    );
    expect(redactSensitiveText("Contact ops@example.com", { emails: false })).toBe(
      "Contact ops@example.com",
    );
    expect(redactSensitiveText("Contact ops@example.com", { emails: true })).toBe(
      "Contact [redacted-email]",
    );
  });

  it("enforces JSON segment cap with fail-closed [unscanned] or keepUnscanned fallback", () => {
    const segments = Array.from({ length: 13 }, (_, idx) =>
      JSON.stringify({ idx, headers: { "X-Custom-Auth": `leak-secret-${idx}` } }),
    ).join(" ");

    const dropped = redactEmbeddedJson(segments);
    expect(dropped).toContain("[unscanned]");
    expect(dropped).not.toContain("leak-secret-12");

    const kept = redactSensitiveText(segments, { keepUnscanned: true });
    expect(kept).not.toContain("[unscanned]");
    expect(kept).not.toContain("leak-secret-12");
    expect(kept).toContain("[redacted]");
  });

  it("redacts before truncating and never splits UTF-16 surrogate pairs", () => {
    const line = `prefix Authorization: Bearer tok_1234567890_secret_tail ${"x".repeat(60)}`;
    const truncated = redactBeforeTruncate(line, 40);
    expect(truncated).not.toContain("tok_1234567890");
    expect(truncated.length).toBeLessThanOrEqual(40);

    const cut = redactBeforeTruncate("abc🚀def", 4);
    expect(cut).toBe("abc");
  });

  it("redacts standalone Bearer and Basic auth schemes without Authorization prefix", () => {
    expect(redactSensitiveText("Bearer secret_token_123456 failed")).toBe(
      "Bearer [redacted] failed",
    );
    expect(redactSensitiveText("Basic dXNlcjpwYXNzMTIz failed")).toBe(
      "Basic [redacted] failed",
    );
  });

  it("preserves valid JSON when Cookie or Set-Cookie headers appear inside JSON strings", () => {
    const cookieJson = redactSensitiveText('{"msg":"Cookie: session=abc123; theme=dark","ok":true}');
    expect(JSON.parse(cookieJson)).toEqual({ msg: "Cookie: [redacted]", ok: true });

    const setCookieJson = redactSensitiveText(
      '{"msg":"Set-Cookie: sid=xyz999; HttpOnly","status":200}',
    );
    expect(JSON.parse(setCookieJson)).toEqual({ msg: "Set-Cookie: [redacted]", status: 200 });
  });

  it("stays linear O(N) on pathological URL userinfo, email, and unclosed-brace inputs", () => {
    const nestedSecret = ["sk", "1234567890"].join("-");
    const urlPayload = `http://${"a:".repeat(25000)}x`;
    const emailPayload = `a@${"a.".repeat(5000)}1`;
    const bracePayload = `${"{ ".repeat(10000)}${JSON.stringify({ token: nestedSecret })}`;

    const t0 = performance.now();
    expect(redactSensitiveText(urlPayload)).toBe(urlPayload);
    const t1 = performance.now();
    expect(redactSensitiveText(emailPayload, { emails: true })).toBe(emailPayload);
    const t2 = performance.now();
    const redactedBrace = redactSensitiveText(bracePayload);
    const t3 = performance.now();

    expect(redactedBrace).not.toContain(nestedSecret);
    expect(redactedBrace).toContain('{"token":"[redacted]"}');
    expect(t1 - t0).toBeLessThan(50);
    expect(t2 - t1).toBeLessThan(50);
    expect(t3 - t2).toBeLessThan(50);
  });
});
