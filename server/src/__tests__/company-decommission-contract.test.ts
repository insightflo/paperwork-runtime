import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, companyMemberships, createDb, executionWorkspaces, heartbeatRuns,
  issues, issueWorkProducts, projects, routines, schedules, workspaceRuntimeServices,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { decommissionCompany } from "../services/company-decommission/index.js";
import {
  assertCompanyAndSandboxCountInvariant,
  captureCompanyAndSandboxSnapshot,
  withEphemeralTestCompany,
} from "../services/company-decommission/ephemeral-test-guard.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

async function walkAllPaths(rootDir: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(dir, entry.name);
      out.push(full);
      if (entry.isDirectory()) await visit(full);
    }
  };
  await visit(rootDir);
  return out;
}

describeDb("company decommission & ephemeral test guard contracts", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoot = "";
  let prevPaperworkHome: string | undefined;
  let prevInstanceId: string | undefined;

  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decomm-contract-"); db = createDb(tempDb.connectionString); }, 60_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  afterEach(async () => {
    if (prevPaperworkHome === undefined) delete process.env.PAPERWORK_HOME; else process.env.PAPERWORK_HOME = prevPaperworkHome;
    if (prevInstanceId === undefined) delete process.env.PAPERWORK_INSTANCE_ID; else process.env.PAPERWORK_INSTANCE_ID = prevInstanceId;
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
    tempRoot = "";
  });

  async function initTempInstance() {
    prevPaperworkHome = process.env.PAPERWORK_HOME;
    prevInstanceId = process.env.PAPERWORK_INSTANCE_ID;
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pw-decomm-"));
    const instanceRoot = path.join(tempRoot, "instances", "default");
    await fs.mkdir(instanceRoot, { recursive: true });
    process.env.PAPERWORK_HOME = tempRoot;
    process.env.PAPERWORK_INSTANCE_ID = "default";
    return instanceRoot;
  }

  function buildApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actor as typeof req.actor; next(); });
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function seedRichCompany(instanceRoot: string, label: string, withActiveRun = false) {
    const companyId = randomUUID();
    const wpRoot = path.join(tempRoot, `wp-${label}`);
    await db.insert(companies).values({
      id: companyId, name: `Company ${label}`, issuePrefix: `${label.toUpperCase()}${companyId.slice(0, 4).toUpperCase()}`,
      workProductRoot: wpRoot, requireBoardApprovalForNewAgents: false,
    });
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: `Agent ${label}`, status: "active" });
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: `Proj ${label}` });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Deliverable" });
    const execWsId = randomUUID();
    const worktreeDir = path.join(instanceRoot, "worktrees", `${companyId}-wt`);
    await db.insert(executionWorkspaces).values({
      id: execWsId, companyId, projectId, sourceIssueId: issueId, mode: "isolated_workspace",
      strategyType: "git_worktree", providerType: "git_worktree", name: "wt", cwd: worktreeDir,
      metadata: { createdByRuntime: true },
    });
    await db.insert(workspaceRuntimeServices).values({
      id: randomUUID(), companyId, projectId, executionWorkspaceId: execWsId, scopeType: "execution_workspace",
      serviceName: "web", status: "running", lifecycle: "ephemeral", provider: "local_process", ownerAgentId: agentId,
    });
    await db.insert(schedules).values({ id: randomUUID(), companyId, agentId, cronExpression: "*/5 * * * *", enabled: true });
    await db.insert(routines).values({ id: randomUUID(), companyId, projectId, assigneeAgentId: agentId, title: "R1", status: "active" });
    if (withActiveRun) await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId, issueId, status: "running" });

    const write = async (p: string, body = "data") => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, body, "utf8"); };
    const finalContent = path.join(wpRoot, "missions", "m1", "content.json");
    const citationsFile = path.join(wpRoot, "missions", "m1", "citations", "citations.json");
    const attemptMedia = path.join(wpRoot, "missions", "m1", "runs", "r1", "steps", "s1", "attempts", "1", "draft.png");
    const imgCache = path.join(wpRoot, "imagegen-cache", "tmp.png");
    await db.insert(issueWorkProducts).values({
      id: randomUUID(), companyId, issueId, type: "report", provider: "local_fs", status: "ready",
      title: "Final", isPrimary: true, metadata: { path: finalContent },
    });

    await Promise.all([
      write(path.join(instanceRoot, "companies", companyId, "codex-home", "config.toml"), "model = \"gpt-5\"\n"),
      write(path.join(instanceRoot, "companies", companyId, "codex-home", "plugins", "paperclip-plugin", "manifest.json"), "{\"v\":1}\n"),
      write(path.join(instanceRoot, "companies", companyId, "codex-home", "sessions", "s1.jsonl"), "{}\n"),
      write(path.join(instanceRoot, "companies", companyId, "services", "svc.log"), "log"),
      write(path.join(instanceRoot, "skills", companyId, "skill.md"), "# skill"),
      write(path.join(instanceRoot, "projects", companyId, "p.txt"), "proj"),
      write(path.join(instanceRoot, "workspaces", agentId, "ws.txt"), "ws"),
      write(path.join(worktreeDir, "file.ts"), "export {};\n"),
      write(path.join(instanceRoot, "data", "storage", companyId, "blob.bin"), "blob"),
      write(path.join(instanceRoot, "data", "run-logs", companyId, "run.ndjson"), "{}\n"),
      write(finalContent, "{\"final\":true}\n"),
      write(citationsFile, "[]\n"),
      write(attemptMedia, "png-bytes"),
      write(imgCache, "cache-bytes"),
    ]);
    return { companyId, companyName: `Company ${label}`, agentId, wpRoot, finalContent, citationsFile, attemptMedia, imgCache };
  }

  it("enforces authz (403), confirmCompanyName (400), dryRun preview, and fail-closed active run guard (409)", async () => {
    const instanceRoot = await initTempInstance();
    const a = await seedRichCompany(instanceRoot, "AUTH1", true);

    await request(buildApp({ type: "agent", agentId: a.agentId, companyId: a.companyId, source: "agent_key" }))
      .post(`/api/companies/${a.companyId}/decommission`).send({ confirmCompanyName: a.companyName }).expect(403);
    await request(buildApp({ type: "board", userId: "u-viewer", source: "session", isInstanceAdmin: false, companyIds: [a.companyId] }))
      .post(`/api/companies/${a.companyId}/decommission`).send({ confirmCompanyName: a.companyName }).expect(403);

    await db.insert(companyMemberships).values({ companyId: a.companyId, principalType: "user", principalId: "co-admin", status: "active", membershipRole: "admin" });
    await request(buildApp({ type: "board", userId: "co-admin", source: "session", isInstanceAdmin: false, companyIds: [a.companyId] }))
      .post(`/api/companies/${a.companyId}/decommission`).send({ mode: "purge", confirmCompanyName: a.companyName }).expect(403);
    const adminApp = buildApp({ type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true });
    await request(adminApp).post(`/api/companies/${a.companyId}/decommission`).send({ confirmCompanyName: "Wrong Name" }).expect(400);

    const dryRes = await request(adminApp).post(`/api/companies/${a.companyId}/decommission`).send({ confirmCompanyName: a.companyName, dryRun: true }).expect(200);
    expect(dryRes.body.dryRun).toBe(true);
    expect(dryRes.body.canProceed).toBe(false);
    expect(dryRes.body.blockers.some((b: { kind: string }) => b.kind === "active_runs")).toBe(true);
    expect(dryRes.body.receiptPath).toBeNull();

    const conflictRes = await request(adminApp).post(`/api/companies/${a.companyId}/decommission`).send({ confirmCompanyName: a.companyName }).expect(409);
    expect(conflictRes.headers["cache-control"]).toBe("no-store");
    expect(conflictRes.body.error).toBe("company_has_active_runs");
    expect(conflictRes.body.count).toBe(1);
  });

  it("archives Company A preserving deliverables, DB history & config.toml while leaving Company B untouched", async () => {
    const instanceRoot = await initTempInstance();
    const a = await seedRichCompany(instanceRoot, "ARCHA", false);
    const b = await seedRichCompany(instanceRoot, "ARCHB", false);
    const adminApp = buildApp({ type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true });

    const res = await request(adminApp)
      .post(`/api/companies/${a.companyId}/decommission`)
      .send({ mode: "archive", confirmCompanyName: a.companyName, reason: "sunset" })
      .expect(200);

    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.mode).toBe("archive");
    expect(res.body.stoppedRuntimeServices).toBe(1);
    expect(res.body.disabledSchedules).toBe(1);
    expect(res.body.disabledRoutines).toBe(1);
    expect(res.body.terminatedAgents).toBe(1);
    expect(res.body.residualPaths).toEqual([]);
    expect(res.body.receiptPath).toBeTruthy();

    const [rowA] = await db.select().from(companies).where(eq(companies.id, a.companyId));
    expect(rowA?.status).toBe("archived");
    expect(rowA?.pauseReason).toBe("decommissioned");

    await expect(fs.stat(a.finalContent)).resolves.toBeDefined();
    await expect(fs.stat(a.citationsFile)).resolves.toBeDefined();
    const configAuditDir = path.join(instanceRoot, "data", "audit", "company-configs", a.companyId);
    await expect(fs.stat(path.join(configAuditDir, "config.toml"))).resolves.toBeDefined();
    const manifestA = JSON.parse(await fs.readFile(path.join(configAuditDir, "plugins-manifest.json"), "utf8"));
    expect(manifestA.plugins.map((p: { name: string }) => p.name)).toContain("paperclip-plugin");
    await expect(fs.stat(a.attemptMedia)).rejects.toThrow();
    await expect(fs.stat(a.imgCache)).rejects.toThrow();
    await expect(fs.stat(path.join(instanceRoot, "companies", a.companyId))).rejects.toThrow();
    await expect(fs.stat(res.body.receiptPath)).resolves.toBeDefined();

    const [rowB] = await db.select().from(companies).where(eq(companies.id, b.companyId));
    expect(rowB?.status).toBe("active");
    await expect(fs.stat(path.join(instanceRoot, "companies", b.companyId, "codex-home", "config.toml"))).resolves.toBeDefined();
    await expect(fs.stat(b.attemptMedia)).resolves.toBeDefined();
  });

  it("purges Company A with zero residual paths outside audit dir while leaving Company B intact", async () => {
    const instanceRoot = await initTempInstance();
    const a = await seedRichCompany(instanceRoot, "PRGA", true);
    const b = await seedRichCompany(instanceRoot, "PRGB", false);
    const adminApp = buildApp({ type: "board", userId: "admin-1", source: "session", isInstanceAdmin: true });

    const res = await request(adminApp)
      .post(`/api/companies/${a.companyId}/decommission`)
      .send({ mode: "purge", confirmCompanyName: a.companyName, cancelInFlightRuns: true })
      .expect(200);

    expect(res.body.mode).toBe("purge");
    expect(res.body.cancelledRuns).toBe(1);
    expect(res.body.residualPaths).toEqual([]);
    expect(res.body.dbPurgeSummary.totalDeletedRows).toBeGreaterThan(0);

    expect(await db.select().from(companies).where(eq(companies.id, a.companyId))).toHaveLength(0);
    await expect(fs.stat(a.wpRoot)).rejects.toThrow();
    const configAuditDir = path.join(instanceRoot, "data", "audit", "company-configs", a.companyId);
    await expect(fs.stat(path.join(configAuditDir, "config.toml"))).resolves.toBeDefined();
    const manifestA = JSON.parse(await fs.readFile(path.join(configAuditDir, "plugins-manifest.json"), "utf8"));
    expect(manifestA.plugins.map((p: { name: string }) => p.name)).toContain("paperclip-plugin");

    const auditDecommPrefix = path.resolve(path.join(instanceRoot, "data", "audit", "company-decommissions"));
    const auditConfigPrefix = path.resolve(path.join(instanceRoot, "data", "audit", "company-configs"));
    const leaked = (await walkAllPaths(instanceRoot)).filter(
      (p) => !p.startsWith(auditDecommPrefix) && !p.startsWith(auditConfigPrefix) && (p.includes(a.companyId) || p.includes(a.agentId)),
    );
    expect(leaked).toEqual([]);
    expect(await db.select().from(companies).where(eq(companies.id, b.companyId))).toHaveLength(1);
    await expect(fs.stat(b.finalContent)).resolves.toBeDefined();
  });

  it("isolates ephemeral test companies and leaves company & sandbox counts invariant even on error", async () => {
    const instanceRoot = await initTempInstance();
    const baseline = await captureCompanyAndSandboxSnapshot(db, { instanceRoot });

    await withEphemeralTestCompany(db, { instanceRoot, name: "Ephemeral Success" }, async (ctx) => {
      await fs.writeFile(path.join(ctx.sandboxDir, "scratch.txt"), "ok", "utf8");
      const mid = await captureCompanyAndSandboxSnapshot(db, { instanceRoot });
      expect(mid.companyCount).toBe(baseline.companyCount + 1);
      expect(mid.sandboxDirCount).toBe(baseline.sandboxDirCount + 1);
    });
    assertCompanyAndSandboxCountInvariant(baseline, await captureCompanyAndSandboxSnapshot(db, { instanceRoot }));

    await expect(
      withEphemeralTestCompany(db, { instanceRoot, name: "Ephemeral Boom" }, async (ctx) => {
        await fs.writeFile(path.join(ctx.sandboxDir, "boom.txt"), "fail", "utf8");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    assertCompanyAndSandboxCountInvariant(baseline, await captureCompanyAndSandboxSnapshot(db, { instanceRoot }));
    await expect(decommissionCompany(db, {
      companyId: randomUUID(), mode: "archive", confirmCompanyName: "x", actor: { actorType: "user", actorId: "board" }, instanceRoot,
    })).rejects.toMatchObject({ status: 404 });
  });
});
