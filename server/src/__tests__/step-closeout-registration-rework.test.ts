import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { recordMissionOwnerDecision } from "../services/missions/mission-owner-recovery-ledger.js";
import { loadAuthorizedNativeToolStepRecovery } from "../services/missions/tool-step-recovery-result.js";
import { registerWorkflowArtifact } from "../services/workflow/agent-api.js";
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
  const registerManual = async (w: Awaited<ReturnType<typeof seed>>, artifactPath: string) => {
    const issue = (await db.select().from(issues).where(eq(issues.id, w.issue)))[0]!;
    return registerWorkflowArtifact({ db, issue,
      actor: { actorType: "agent", actorId: w.agent, agentId: w.agent, runId: w.heartbeat },
      data: { path: artifactPath, type: "artifact" } });
  };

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

  it("restamps a manual registration spelled with repeated slashes and parent segments", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await mkdir(path.join(w.stepDir, "nested"), { recursive: true });
    await writeFile(artifact, "first");
    const manualSpelling = `${w.stepDir}//nested/../report.md`;
    const existing = await registerManual(w, manualSpelling);

    const result = await invoke(w, { artifactPaths: [artifact] });

    expect(result.status).toBe(200);
    const rows = await products(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(existing.id);
    expect(rows[0]?.externalId).toBe(artifact);
    expect(rows[0]?.metadata?.path).toBe(artifact);
  });

  it("restamps a manual registration spelled with a different unicode normalization", async () => {
    const w = await seed();
    const nfc = path.join(w.stepDir, "café.md");
    const nfd = path.join(w.stepDir, "cafe\u0301.md");
    await writeFile(nfc, "first");
    await link(nfc, nfd).catch(() => undefined);
    const existing = await registerManual(w, nfd);

    const result = await invoke(w, { artifactPaths: [nfc] });

    expect(result.status).toBe(200);
    const rows = await products(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(existing.id);
    expect(rows[0]?.externalId).toBe(nfc);
    expect(rows[0]?.metadata?.path).toBe(nfc);
  });

  it("makes a closeout-registered product visible to recover_artifact", async () => {
    const w = await seed();
    const artifact = path.join(w.stepDir, "report.md");
    await writeFile(artifact, "recovered");
    expect((await invoke(w, { artifactPaths: [artifact] })).status).toBe(200);
    const [product] = await products(w);
    expect(product).toBeTruthy();

    const ownerActionId = randomUUID();
    const ownerHeartbeatId = randomUUID();
    await db.insert(issues).values({ id: ownerActionId, companyId: w.company, missionId: w.mission,
      identifier: `${w.issueIdentifier}-U`, title: "Recover artifact", status: "in_progress",
      originKind: "mission_main_executor_unblock", originId: w.issue, assigneeAgentId: w.agent });
    await db.insert(heartbeatRuns).values({ id: ownerHeartbeatId, companyId: w.company, agentId: w.agent,
      issueId: ownerActionId, status: "running", startedAt: new Date("2026-01-01T00:00:04.000Z") });
    await recordMissionOwnerDecision({
      db,
      issue: { id: ownerActionId, companyId: w.company, missionId: w.mission },
      submission: { decision: "recover_artifact", sourceIssueRef: w.issue },
      sourceIssueId: w.issue,
      heartbeatRunId: ownerHeartbeatId,
    });

    const authorized = await loadAuthorizedNativeToolStepRecovery({
      db,
      companyId: w.company,
      missionId: w.mission,
      missionOwnerAgentId: w.agent,
      ownerActionIssue: { id: ownerActionId, identifier: null, originId: w.issue },
      sourceIssue: { id: w.issue, identifier: w.issueIdentifier },
    });

    expect(authorized).toMatchObject({ workProductId: product.id, artifactPath: artifact });
    const registration = (await db.select().from(activityLog)).find((row) =>
      row.action === "issue.workflow_artifact_registered" && row.entityId === w.issue);
    expect(registration?.details).toMatchObject({ workProductId: product.id, type: "artifact", path: artifact });
  });
});
