import { describe, expect, it } from "vitest";
import { ownerHumanCardAccessLogProps } from "../middleware/logger.js";

describe("owner human-card 422 access-log hygiene", () => {
  it("keeps sentinel submission evidence out of the serialized log line", () => {
    const sentinel = "SENTINEL_REJECTED_EVIDENCE_NEVER_LOG";
    const body = { decision: "request_input", evidence: sentinel };
    const props = ownerHumanCardAccessLogProps(
      { body, route: { path: "/api/issues/:issueId/owner-recovery/decision" } },
      { statusCode: 422 },
      { error: { details: { admissionCauseCode: "EVIDENCE_REQUIRED" } }, reqBody: body, reqParams: { issueId: "issue-1" } },
    );
    const serializedLogLine = JSON.stringify({ msg: "POST /api/issues/x/owner-recovery/decision 422", ...props });
    expect(serializedLogLine).toContain("EVIDENCE_REQUIRED");
    expect(serializedLogLine).toContain("reqBodyBytes");
    expect(serializedLogLine).not.toContain(sentinel);
    expect(props).not.toHaveProperty("reqBody");
  });
});
