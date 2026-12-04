import { describe, expect, it } from "vitest";
import {
  classifyPaperworkError,
  extractErrorReference,
  formatDiagnosticId,
  userErrorDetails,
} from "./user-errors";

describe("user-errors", () => {
  it("formats canonical PW-* diagnostic IDs across HTTP, SYS, DB, and APP domains", () => {
    expect(formatDiagnosticId("HTTP", 403, "session_inactive")).toBe("PW-HTTP-403-SESSION_INACTIVE");
    expect(formatDiagnosticId("SYS", "econnrefused")).toBe("PW-SYS-ECONNREFUSED");
    expect(formatDiagnosticId("DB", "23505")).toBe("PW-DB-23505");
    expect(formatDiagnosticId("APP", "provider overloaded")).toBe("PW-APP-PROVIDER_OVERLOADED");
    expect(formatDiagnosticId("APP", null, "")).toBeNull();
  });

  it("extracts diagnostic references from structured errors, errno text, and [diag:PW-*] tags", () => {
    const httpErr = { status: 403, body: { error: "session_inactive" }, message: "Forbidden" };
    expect(extractErrorReference(httpErr)).toBe("PW-HTTP-403-SESSION_INACTIVE");
    expect(extractErrorReference("ECONNREFUSED 127.0.0.1:5432")).toBe("PW-SYS-ECONNREFUSED");
    expect(extractErrorReference("some failure", "provider_overloaded")).toBe(
      "PW-APP-PROVIDER_OVERLOADED",
    );
    expect(extractErrorReference("[diag:PW-DB-SQLITE_FULL] disk write failed")).toBe(
      "PW-DB-SQLITE_FULL",
    );
  });

  it("classifies errors via structured fields first and falls back to text signals", () => {
    expect(classifyPaperworkError({ status: 401, message: "bad auth" })).toBe("authentication");
    expect(classifyPaperworkError({ status: 429, message: "rate limited" })).toBe("quota_throttled");
    expect(classifyPaperworkError({ code: "ENOSPC", message: "no space" })).toBe("storage_io");
    expect(classifyPaperworkError("Request timed out after 30s")).toBe("timed_out");
    expect(classifyPaperworkError("Unexpected failure")).toBe("runtime_fault");
  });

  it("falls back on internal stack/path/SQL leaks and redacts secrets in safe runtime faults", () => {
    const fallback = "Operation failed. Inspect trace logs.";

    const stackLeak = userErrorDetails("Boom\n  at runStep (/Users/alice/app/index.ts:42:9)", fallback);
    expect(stackLeak.category).toBe("runtime_fault");
    expect(stackLeak.message).toBe(fallback);

    const sqlLeak = userErrorDetails("SELECT id FROM agents WHERE company_id = '1'", fallback);
    expect(sqlLeak.message).toBe(fallback);

    const secretMsg = userErrorDetails(
      `[diag:PW-APP-PROVIDER_OVERLOADED] token=${["sk", "test", "example", "12345678"].join("-")} failed`,
      fallback,
      "provider_overloaded",
    );
    expect(secretMsg.reference).toBe("PW-APP-PROVIDER_OVERLOADED");
    expect(secretMsg.message).toBe("token=[redacted] failed");
  });

  it("never leaks free-form or secret-bearing body.error strings into details.reference", () => {
    const fallback = "Request failed.";
    const secretInBody = userErrorDetails(
      { status: 500, body: { error: `Failed: ${["sk", "proj", "abc123456789"].join("-")}` }, message: "HTTP 500" },
      fallback,
    );
    expect(secretInBody.reference).toBe("PW-HTTP-500");

    const pathInBody = userErrorDetails(
      { status: 500, body: { error: "EACCES /Users/alice/.ssh/id_rsa" }, message: "HTTP 500" },
      fallback,
    );
    expect(pathInBody.reference).toBe("PW-HTTP-500");

    const bareSecretToken = userErrorDetails(
      { status: 500, body: { error: ["sk", "proj", "abc123456789"].join("-") }, message: "HTTP 500" },
      fallback,
    );
    expect(bareSecretToken.reference).toBe("PW-HTTP-500");

    const structured = userErrorDetails(
      { status: 403, body: { error: "session_inactive" }, message: "Forbidden" },
      fallback,
    );
    expect(structured.reference).toBe("PW-HTTP-403-SESSION_INACTIVE");
  });
});
