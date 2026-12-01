import { createHash } from "node:crypto";
import { mkdir, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueWorkProducts,
  issues,
  missions,
  toolDefinitions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CloseoutArtifactPinningHooks } from "../services/workflow/step-closeout-artifact-pin.js";
import { executeStepCloseoutTool, STEP_CLOSEOUT_ARTIFACT_MAX_BYTES } from "../services/workflow/step-closeout-tool.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { expectNoStepCloseout, seedStepCloseoutWorld, stepCloseoutProducts } from "./helpers/step-closeout-scenario.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("step-closeout descriptor-pinned artifact sealing", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-step-closeout-toctou-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
    tempDirs.clear();
    await db.delete(activityLog);
    await db.delete(workflowTransitionEvents);
    await db.delete(issueWorkProducts);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(workflowStepRuns);
    await db.delete(workflowRuns);
    await db.delete(issues);
    await db.delete(toolDefinitions);
    await db.delete(workflowDefinitions);
    await db.delete(missions);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  const seed = () => seedStepCloseoutWorld(db, tempDirs);
  const invoke = (
    w: Awaited<ReturnType<typeof seed>>,
    parameters: Record<string, unknown>,
    artifactPinningHooks?: CloseoutArtifactPinningHooks,
  ) => executeStepCloseoutTool({
    db,
    companyId: w.company,
    agentId: w.agent,
    heartbeatRunId: w.heartbeat,
    issueId: w.issue,
    toolName: "step-closeout",
    parameters,
    artifactPinningHooks,
  });
  const products = (w: Awaited<ReturnType<typeof seed>>) => stepCloseoutProducts(db, w);

  it("seals a normal file with the exact sha256 of its content", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    const content = "closeout bytes pinned to one descriptor\n";
    await writeFile(artifact, content);

    const result = await invoke(w, { artifactPaths: [artifact] });

    expect(result.status).toBe(200);
    const rows = await products(w);
    const expected = createHash("sha256").update(content).digest("hex");
    expect(rows).toHaveLength(1);
    expect((rows[0]?.metadata?.workflowProducer as { sha256?: string })?.sha256).toBe(expected);
    expect(rows[0]?.metadata?.sha256).toBe(expected);
  });

  it("rejects a final-component symlink installed between validation and open", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    const target = path.join(w.stepDir, "target.md");
    await writeFile(artifact, "validated");
    await writeFile(target, "replacement");

    const result = await invoke(w, { artifactPaths: [artifact], comment: "must not persist" }, {
      beforeOpen: async () => {
        await rm(artifact);
        await symlink(target, artifact);
      },
    });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("detects a validated inode moved away through a parent-directory swap before open", async () => {
    const w = await seed();
    const nested = path.join(w.stepDir, "nested");
    const artifact = path.join(nested, "report.md");
    await mkdir(nested, { recursive: true });
    await writeFile(artifact, "validated");

    const result = await invoke(w, { artifactPaths: [artifact] }, {
      beforeOpen: async () => {
        await rename(nested, path.join(w.stepDir, "nested-original"));
        await mkdir(nested);
        await writeFile(artifact, "replacement");
      },
    });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("aborts sealing when the descriptor stream exceeds the size cap after fstat", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "small at fstat");
    const chunk = Buffer.alloc(1024 * 1024, 1);
    let yielded = 0;

    const result = await invoke(w, { artifactPaths: [artifact] }, {
      createReadStream: () => (async function* () {
        for (let index = 0; index < 65; index += 1) {
          yielded += 1;
          yield chunk;
        }
      })(),
    });

    expect([409, 422]).toContain(result.status);
    expect(yielded).toBe(65);
    await expectNoStepCloseout(db, w);
  });

  it("rejects an oversized replacement opened after validation", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    const replacement = path.join(w.stepDir, "oversized-replacement.md");
    await writeFile(artifact, "small validated file");

    const result = await invoke(w, { artifactPaths: [artifact] }, {
      beforeOpen: async () => {
        await writeFile(replacement, "x");
        await truncate(replacement, STEP_CLOSEOUT_ARTIFACT_MAX_BYTES + 1);
        await rename(replacement, artifact);
      },
    });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("does not confuse an unrelated inode at the same path with the validated file", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "validated");

    const result = await invoke(w, { artifactPaths: [artifact] }, {
      beforeOpen: async () => {
        await writeFile(path.join(w.stepDir, "replacement.md"), "replacement");
        await rename(path.join(w.stepDir, "replacement.md"), artifact);
      },
    });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });
});
