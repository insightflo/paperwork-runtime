import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, effectIntents } from "@paperclipai/db";
import { artifactContractSchema, type ArtifactContract } from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  CMS_PUBLISH_EFFECT_KIND,
  DEFAULT_PUBLICATION_EFFECT_KIND,
  prepareCmsPublishIntent,
  resolvePublicationEffectKind,
} from "../services/workflow/cms-publish-intent.js";
import { reviewQaToolInputContract, type PlanningArtifactTool } from "../services/missions/mission-plan-publication-contract.js";

const basePublicationContract = {
  role: "publication",
  resultFileName: "published.json",
  resultSchemaVersion: "workflow.publication-result.v1",
  resultAdapter: "generic",
  inputParams: {},
  deploymentFiles: ["publish.mjs"],
  inputEnvelopeVersion: "workflow.artifact-input.v1",
  publication: {
    identity: { param: "entry" },
    bindings: [{ resultPointer: "/date", parameter: "day", optional: true }],
    publishedAt: { resultPointer: "/publishedAt", dateParam: "day", suffix: "T00:00:00Z" },
  },
} as const;

let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("p065f-w6a-");
  db = createDb(temp.connectionString);
}, 60000);

afterAll(async () => {
  await db?.$client.end();
  await temp?.cleanup();
});

describe("P0-65f Wave 6a: publication.effectKind + parameterized QA input copy", () => {
  it("validates optional publication.effectKind bounds (1..120 chars)", () => {
    const valid1 = { ...basePublicationContract, publication: { ...basePublicationContract.publication, effectKind: "a" } };
    const valid120 = { ...basePublicationContract, publication: { ...basePublicationContract.publication, effectKind: "k".repeat(120) } };
    const empty = { ...basePublicationContract, publication: { ...basePublicationContract.publication, effectKind: "" } };
    const tooLong = { ...basePublicationContract, publication: { ...basePublicationContract.publication, effectKind: "k".repeat(121) } };

    expect(artifactContractSchema.safeParse(valid1).success).toBe(true);
    expect(artifactContractSchema.safeParse(valid120).success).toBe(true);
    expect(artifactContractSchema.safeParse(empty).success).toBe(false);
    expect(artifactContractSchema.safeParse(tooLong).success).toBe(false);
  });

  it("resolves publication effectKind with legacy-publication A1 compat and generic default", () => {
    expect(resolvePublicationEffectKind({
      resultAdapter: "generic",
      publication: { ...basePublicationContract.publication, effectKind: "workflow.webhook_notify" },
    } as Pick<ArtifactContract, "resultAdapter" | "publication">)).toBe("workflow.webhook_notify");

    expect(resolvePublicationEffectKind({
      resultAdapter: "legacy-publication",
      publication: basePublicationContract.publication,
    } as Pick<ArtifactContract, "resultAdapter" | "publication">)).toBe(CMS_PUBLISH_EFFECT_KIND);

    expect(resolvePublicationEffectKind({
      resultAdapter: "generic",
      publication: basePublicationContract.publication,
    } as Pick<ArtifactContract, "resultAdapter" | "publication">)).toBe(DEFAULT_PUBLICATION_EFFECT_KIND);

    expect(resolvePublicationEffectKind(null)).toBe(DEFAULT_PUBLICATION_EFFECT_KIND);
  });

  it("scopes prepareCmsPublishIntent rows by effectKind without colliding on contentId and defaults to cms_publish", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Wave6a", issuePrefix: companyId.slice(0, 8) });

    const custom = await prepareCmsPublishIntent(db, {
      companyId,
      contentId: "shared-item",
      payload: { step: "notify", v: 1 },
      attemptRunId: "req-webhook-1",
      effectKind: "workflow.webhook_notify",
    });
    expect(custom.kind).toBe("execute");
    if (custom.kind !== "execute") throw new Error("expected execute");
    expect(custom.row.effectKind).toBe("workflow.webhook_notify");

    const defaulted = await prepareCmsPublishIntent(db, {
      companyId,
      contentId: "shared-item",
      payload: { step: "publish", v: 2 },
      attemptRunId: "req-cms-1",
    });
    expect(defaulted.kind).toBe("execute");
    if (defaulted.kind !== "execute") throw new Error("expected execute");
    expect(defaulted.row.effectKind).toBe(CMS_PUBLISH_EFFECT_KIND);

    const sameKindConflict = await prepareCmsPublishIntent(db, {
      companyId,
      contentId: "shared-item",
      payload: { step: "notify", v: 3 },
      attemptRunId: "req-webhook-2",
      effectKind: "workflow.webhook_notify",
    });
    expect(sameKindConflict.kind).toBe("conflict");

    const rows = await db.select().from(effectIntents).where(eq(effectIntents.companyId, companyId));
    expect(rows.map(r => r.effectKind).sort()).toEqual(["workflow.cms_publish", "workflow.webhook_notify"]);
  }, 45000);

  it("parameterizes reviewQaToolInputContract error messages from contract.inputParams", () => {
    const customQaTool: PlanningArtifactTool = {
      name: "custom-qa",
      adapterConfig: {
        artifactContract: {
          role: "qa",
          inputParams: {
            out: "outFile",
            html: "pageHtml",
            content: "payload",
            manifest: "pageManifest",
            assetsDir: "bundleDir",
          },
          defaultRules: { rules: {} },
          resultAdapter: "generic",
          bundleManifest: { fileName: "page-input.json", ancillaryRoles: [] },
          resultFileName: "qa-result.json",
          deploymentFiles: ["custom-qa.mjs"],
          resultSchemaVersion: "workflow.qa-result.v1",
          inputEnvelopeVersion: "workflow.artifact-input.v1",
        },
      },
    };

    const both = reviewQaToolInputContract(
      [{ id: "qa", toolName: "custom-qa", toolArgs: { payload: "a.json", pageHtml: "a.html", bundleDir: "/tmp" } }],
      [customQaTool],
    );
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ code: "invalid_qa_tool_input_contract", severity: "invalid" });
    expect(both[0].message).toContain("payload");
    expect(both[0].message).toContain("bundleDir");
    expect(both[0].message).toContain("pageHtml");
    expect(both[0].message).toContain("pageManifest");
    expect(both[0].message).not.toContain("content.json");
    expect(both[0].message).not.toContain("assetsDir");

    const missingManifest = reviewQaToolInputContract(
      [{ id: "qa", toolName: "custom-qa", toolArgs: { pageHtml: "a.html", bundleDir: "/tmp" } }],
      [customQaTool],
    );
    expect(missingManifest).toHaveLength(1);
    expect(missingManifest[0].message).toContain("pageHtml");
    expect(missingManifest[0].message).toContain("pageManifest");
    expect(missingManifest[0].message).toContain("payload");
    expect(missingManifest[0].message).toContain("bundleDir");
    expect(missingManifest[0].message).not.toContain("content.json");
    expect(missingManifest[0].message).not.toContain("assetsDir");

    const missingBundleDir = reviewQaToolInputContract(
      [{ id: "qa", toolName: "custom-qa", toolArgs: { payload: "a.json" } }],
      [customQaTool],
    );
    expect(missingBundleDir).toHaveLength(1);
    expect(missingBundleDir[0].message).toContain("payload");
    expect(missingBundleDir[0].message).toContain("bundleDir");
    expect(missingBundleDir[0].message).not.toContain("content.json");
    expect(missingBundleDir[0].message).not.toContain("assetsDir");
  });
});
