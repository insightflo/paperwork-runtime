import { describe, expect, it } from "vitest";
import { singleValidationIssueCompanyId } from "../services/workflow/workflow-validation-recheck.js";

describe("singleValidationIssueCompanyId", () => {
  const issue = (companyId: string) => ({ companyId });

  it("returns the shared company for same-company validation candidates", () => {
    const rows = new Map([
      ["issue-a", issue("company-1")],
      ["issue-b", issue("company-1")],
    ]);
    expect(singleValidationIssueCompanyId(rows, ["issue-a", "issue-b"])).toBe("company-1");
  });

  it("fails open to the legacy unscoped query for mixed or missing companies", () => {
    const mixed = new Map([
      ["issue-a", issue("company-1")],
      ["issue-b", issue("company-2")],
    ]);
    expect(singleValidationIssueCompanyId(mixed, ["issue-a", "issue-b"])).toBeNull();
    expect(singleValidationIssueCompanyId(mixed, ["issue-a", "missing"])).toBeNull();
    expect(singleValidationIssueCompanyId(new Map(), [])).toBeNull();
  });
});
