import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildWorkProductRegistrationContractLines } from "../services/work-products/artifact-registration-instructions.js";
import { WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION } from "../services/heartbeat-wp-registration-retry.js";

function repoFile(relative: string): string {
  return fileURLToPath(new URL(`../../../${relative}`, import.meta.url));
}

describe("image artifact registration retry-loop prevention", () => {
  it("work product contract lines declare valid local-file types and the image rule", () => {
    const text = buildWorkProductRegistrationContractLines().join("\n");
    expect(text).toContain("`type` must be exactly `artifact` or `document`");
    expect(text).toContain("`image` and `file` are invalid");
    expect(text).toContain("Use `artifact` for image/binary assets");
    expect(text).toContain("`.png`");
    expect(text).toContain("do not repeat the same payload or cycle `image`/`document`");
    expect(text).toContain("stop and report the exact error instead of retrying");
  });

  it("registration retry wake action fits the 120-char limit and names the image type", () => {
    expect(WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION.length).toBeLessThanOrEqual(120);
    expect(WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION).toContain("type=artifact");
    expect(WORK_PRODUCT_REGISTRATION_RETRY_REQUIRED_ACTION).toContain("Workflow API");
  });

  it("paperclip skill closeout teaches the image artifact type and bounded retry", async () => {
    const skill = await readFile(repoFile("skills/paperclip/SKILL.md"), "utf8");
    expect(skill).toContain('Use `type: "artifact"` for image/binary assets');
    expect(skill).toContain("do not repeat the same payload or cycle `image`/`document`");
    expect(skill).toContain('{ "path": "/absolute/path/to/diagram.png", "type": "artifact" }');
  });

  it("paperclip api reference documents the image artifact rule", async () => {
    const reference = await readFile(repoFile("skills/paperclip/references/api-reference.md"), "utf8");
    expect(reference).toContain('Use `type: "artifact"` for image/binary assets');
    expect(reference).toContain("`image` and `file` are invalid local-file types");
    expect(reference).toContain("The server rejects image files sent as `document`");
  });
});
