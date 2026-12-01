import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  expectNoStepCloseout,
  invokeStepCloseout,
  seedStepCloseoutWorld,
  stepCloseoutProducts,
} from "./helpers/step-closeout-scenario.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("step-closeout registration rework", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-step-closeout-rework-");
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
  const invoke = (w: Awaited<ReturnType<typeof seed>>, parameters: Record<string, unknown>) => invokeStepCloseout(db, w, parameters);
  const products = (w: Awaited<ReturnType<typeof seed>>) => stepCloseoutProducts(db, w);

  it("rejects a symlinked file inside the step output root", async () => {
    const w = await seed();
    const target = path.join(w.stepDir, "target.md");
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(target, "target");
    await symlink(target, artifact);

    const result = await invoke(w, { artifactPaths: [artifact], comment: "must not persist" });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("rejects a symlinked subdirectory whose target escapes the step output root", async () => {
    const w = await seed();
    const outside = await mkdtemp(path.join(tmpdir(), "closeout-outside-"));
    tempDirs.add(outside);
    await writeFile(path.join(outside, "report.md"), "outside");
    await symlink(outside, path.join(w.stepDir, "nested"));

    const result = await invoke(w, { artifactPaths: [path.join(w.stepDir, "nested", "report.md")] });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("rejects a symlinked step output root pointing outside the run workspace", async () => {
    const w = await seed();
    const outside = await mkdtemp(path.join(tmpdir(), "closeout-root-outside-"));
    tempDirs.add(outside);
    await writeFile(path.join(outside, "report.md"), "outside");
    await rm(w.stepDir, { recursive: true, force: true });
    await symlink(outside, w.stepDir);

    const result = await invoke(w, { artifactPaths: [path.join(w.stepDir, "report.md")] });

    expect(result.status).toBe(422);
    expect(result.body.error).toBe("step_closeout_artifact_invalid");
    await expectNoStepCloseout(db, w);
  });

  it("accepts a legitimate nested regular file below the step output root", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "nested", "report.md");
    await mkdir(path.dirname(artifact), { recursive: true });
    await writeFile(artifact, "nested result");

    const result = await invoke(w, { artifactPaths: [artifact] });

    expect(result.status).toBe(200);
    const rows = await products(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ externalId: artifact, title: "report.md" });
  });
});
