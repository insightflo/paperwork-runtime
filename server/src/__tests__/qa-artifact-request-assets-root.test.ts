import path from "node:path";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { workflowDefinitions, workflowRuns, workflowStepOutputBindings, workflowStepRuns } from "@paperclipai/db";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCommitSourceHarness, issueC02, type C02Case } from "./helpers/c02-fixture.js";
import { commitBuffers } from "./qa-correction-commit-fixture.js";
import { freezeArtifactAttempt } from "../services/workflow/artifact-contract-runtime.js";
import { resolveWorkflowToolStepArgs } from "../services/workflow/tool-step-args.js";
import { prepareQaArtifactRequest, resolveSiblingAssetsDir } from "../services/workflow/qa-artifact-request.js";

// P2-7 / N6-b (RES-13344): a content artifact that lives inside `assets/` renders
// `dirname(content)/assets` = `.../assets/assets`, so every `assetFile` read ends in ENOENT.
// Layouts must be normalized without moving the valid `content.json` + sibling `assets/` case.
describe("P2-7 / N6-b sibling assets root normalization", () => {
  let owned: Awaited<ReturnType<typeof createCommitSourceHarness>>;
  beforeAll(async () => {
    owned = await createCommitSourceHarness();
    vi.stubEnv("PAPERCLIP_STORAGE_PROVIDER", "local_disk");
    vi.stubEnv("PAPERCLIP_STORAGE_LOCAL_DIR", path.join(owned.root, "assets-root-storage"));
  }, 120000);
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { try { await owned?.close(); } finally { vi.unstubAllEnvs(); } }, 120000);

  /** Real dispatch freeze, selector, pins and request writer — no declared input is the oracle. */
  async function ready(c: C02Case) {
    const { s } = c;
    const [run] = await c.peer.select().from(workflowRuns).where(eq(workflowRuns.id, s.p.workflowRunId));
    const [definition] = await c.peer.select().from(workflowDefinitions).where(eq(workflowDefinitions.id, run!.workflowId));
    const workflowSteps = definition!.stepsJson as Parameters<typeof resolveWorkflowToolStepArgs>[0]["workflowSteps"];
    const qa = workflowSteps.find(item => item.id === c.s.f.qa.stepId)!;
    const [current] = await c.peer.select().from(workflowStepRuns).where(eq(workflowStepRuns.id, c.s.f.qa.id));
    const requestId = "p27-tool:" + randomUUID();
    const artifactExecution = freezeArtifactAttempt({ adapterConfig: { artifactContract: s.request.artifactExecution.contract },
      step: qa, executionGeneration: current!.executionGeneration, requestId });
    if (!artifactExecution) throw Error("controlled frozen QA required");
    await c.peer.update(workflowStepRuns).set({ status: "running", lastDispatchRequestId: requestId,
      metadata: { ...current!.metadata, artifactExecution } }).where(eq(workflowStepRuns.id, current!.id));
    await c.peer.update(workflowStepOutputBindings).set({ sourceExecutionGeneration: s.producer.executionGeneration })
      .where(eq(workflowStepOutputBindings.id, s.f.bindingId));
    const toolArgs = { content: "{$steps.produce.workProductPath}", assets: "{$steps.produce.siblingAssetsDir}" };
    const parameters = await resolveWorkflowToolStepArgs({ db: s.db, run: run!, consumerStepRunId: current!.id,
      workflowSteps, step: { ...qa, toolArgs } });
    return { db: s.db, companyId: s.p.companyId, workflowRunId: s.p.workflowRunId, stepRunId: current!.id,
      stepId: current!.stepId, requestId, artifactExecution, parameters };
  }
  async function prepare(c: C02Case, assets?: string) {
    const input = await ready(c);
    const result = await prepareQaArtifactRequest({ ...input,
      parameters: assets === undefined ? input.parameters : { ...input.parameters, assets } });
    if (!result) throw Error("actual QA request required");
    return { input, result };
  }

  it.each([
    ["/missions/m/draft/assets", "/missions/m/draft/assets"],
    // A trailing separator alone is never rewritten; only an actual doubled segment is.
    ["/missions/m/draft/assets/", "/missions/m/draft/assets/"],
    ["/missions/m/draft", "/missions/m/draft"],
    ["/missions/m/draft/assets-nested", "/missions/m/draft/assets-nested"],
    ["/missions/m/draft/assets/assets", "/missions/m/draft/assets"],
    ["/missions/m/draft/assets/assets/", "/missions/m/draft/assets"],
    ["/missions/m/draft/site/assets/assets/assets", "/missions/m/draft/site/assets"],
    ["assets/assets", "assets/assets"],
    ["", ""],
  ])("normalizes declared %s to %s", (declared, expected) => {
    expect(resolveSiblingAssetsDir(declared)).toBe(expected);
  });

  it("keeps the valid content.json + sibling assets layout byte-for-byte unchanged", async () => {
    const c = await issueC02(owned, { mode: "content" }), { input, result } = await prepare(c);
    // The issued B revision root, not the superseded draft directory, owns the current bytes.
    const assets = path.join(c.applied.revisions[0]!.root, "assets"), declared = input.parameters.assets as string;
    expect(declared).toBe(assets);
    expect(result.snapshot.input.assetsRoot).toBe(declared);
    expect(result.snapshot.input.assetManifest.map(a => a.fileName))
      .toEqual(Array.from({ length: 9 }, (_, i) => `img-${i}.png`));
    expect(await readFile(path.join(result.snapshot.outputRoot, "input", "assets", "img-0.png")))
      .toEqual(commitBuffers("content", "new").get("assets/img-0.png")!);
  }, 30000);

  it("resolves a doubled assets/assets candidate from an image primary back to the real assets root", async () => {
    const c = await issueC02(owned, { mode: "content" });
    const assets = path.join(c.applied.revisions[0]!.root, "assets"), doubled = path.join(assets, "assets");
    const { result } = await prepare(c, doubled);
    // Pre-fix this read every assetFile from `.../assets/assets` and failed with ENOENT.
    expect(result.snapshot.input.assetsRoot).toBe(assets);
    expect(result.snapshot.input.assetsRoot).not.toBe(doubled);
    const files = commitBuffers("content", "new");
    for (const index of [0, 4, 8]) {
      expect(await readFile(path.join(result.snapshot.outputRoot, "input", "assets", `img-${index}.png`)))
        .toEqual(files.get(`assets/img-${index}.png`)!);
    }
    expect(result.snapshot.input.assetManifest.map(a => a.fileName))
      .toEqual(Array.from({ length: 9 }, (_, i) => `img-${i}.png`));
    expect(result.parameters.assets).toBe(path.join(result.snapshot.outputRoot, "input", "assets"));
  }, 30000);

  it("does not widen a non-assets directory segment that merely starts with assets", async () => {
    const c = await issueC02(owned, { mode: "content" });
    const sibling = path.join(c.applied.revisions[0]!.root, "assets-archive");
    // Only an exact `assets` basename is normalized; an unrelated directory keeps failing closed.
    await expect(prepare(c, sibling)).rejects.toThrow(/artifact-io/);
  }, 30000);
});
