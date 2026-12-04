import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function repoFile(relative: string): string {
  return fileURLToPath(new URL(`../../../${relative}`, import.meta.url));
}

const SKILL_PATH = "skills/paperclip/SKILL.md";
const API_REFERENCE_PATH = "skills/paperclip/references/api-reference.md";
const OPERATIONS_REFERENCE_PATH = "skills/paperclip/references/operations-reference.md";
const COMPANY_SKILLS_REFERENCE_PATH = "skills/paperclip/references/company-skills.md";

describe("paperclip skill token budget", () => {
  it("keeps the always-loaded skill compact", async () => {
    const skillStat = await stat(repoFile(SKILL_PATH));

    expect(skillStat.size).toBeLessThanOrEqual(14_000);
  });

  it("preserves mandatory operational, approval, receipt, evidence, and closeout contracts", async () => {
    const skill = await readFile(repoFile(SKILL_PATH), "utf8");

    const requiredPhrases = [
      "PAPERCLIP_AGENT_ID",
      "PAPERCLIP_COMPANY_ID",
      "PAPERCLIP_API_URL",
      "PAPERCLIP_RUN_ID",
      "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID",
      "POST /api/agents/me/mission-search",
      "Call it BEFORE any raw `rg`/`find`/`git ls-files`/`tree`",
      "GET /api/agents/me/inbox-lite",
      "GET /api/issues/{issueId}/heartbeat-context",
      "PAPERCLIP_WAKE_COMMENT_ID",
      "POST /api/issues/{issueId}/checkout",
      "Never retry a 409",
      "GET /api/approvals/{approvalId}",
      "/api/approvals/{approvalId}/issues",
      "POST /api/issues/{issueId}/workflow/artifacts",
      "POST /api/issues/{issueId}/workflow/verdict",
      "POST /api/issues/{issueId}/workflow/complete",
      "official receipt/evidence of workflow work",
      "`type` must be exactly `artifact` or `document`",
      'Use `type: "artifact"` for image/binary assets',
      "do not repeat the same payload or cycle `image`/`document`",
      '{ "path": "/absolute/path/to/diagram.png", "type": "artifact" }',
      '`type: "preview_url"` and `url`',
      "`pass`, `request_changes`, `insufficient_evidence`",
      "[ARTIFACT]: <absolute path>",
      "Approval gates cannot be bypassed",
      "CEO-safe company import/export routes are limited to board users and the same company's CEO",
      "Setting an agent instructions path is allowed only for the target agent itself or an ancestor manager",
      "Company skill installation/assignment is restricted to authorized managers",
      "../im-human/SKILL.md",
    ];

    for (const phrase of requiredPhrases) {
      expect(skill).toContain(phrase);
    }

    expect(skill).not.toContain("paperclip.ing");
    expect(skill).not.toContain("Co-Authored-By: Paperclip");
    expect(skill.replace(/X-Paperclip-Run-Id/g, "")).not.toMatch(/\bPaperclip\b/);
    expect(skill).not.toMatch(/openclaw/i);
  });

  it("preserves progressive-disclosure pointers and moved reference material", async () => {
    const skill = await readFile(repoFile(SKILL_PATH), "utf8");
    const apiReference = await readFile(repoFile(API_REFERENCE_PATH), "utf8");
    const operationsReference = await readFile(repoFile(OPERATIONS_REFERENCE_PATH), "utf8");
    const companySkillsReference = await readFile(repoFile(COMPANY_SKILLS_REFERENCE_PATH), "utf8");

    expect(skill).toContain(API_REFERENCE_PATH);
    expect(skill).toContain(OPERATIONS_REFERENCE_PATH);
    expect(skill).toContain(COMPANY_SKILLS_REFERENCE_PATH);
    expect(operationsReference).toContain("## Mission Search — Full Scope & Result Semantics");
    expect(operationsReference).toContain("## Heartbeat Endpoint Quick Reference");
    expect(operationsReference).toContain("## Planning Documents");
    expect(operationsReference).toContain("## Manual Local CLI Mode");
    expect(operationsReference).toContain("## Self-Test Playbook (App-Level)");
    expect(apiReference).toContain('Use `type: "artifact"` for image/binary assets');
    expect(apiReference).toContain("`image` and `file` are invalid local-file types");
    expect(apiReference).toContain("The server rejects image files sent as `document`");
    expect(companySkillsReference).toContain("# Company Skills Workflow");
  });
});
