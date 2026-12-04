import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, projects, projectWorkspaces } from "@paperclipai/db";
import { decommissionCompany } from "../services/company-decommission/index.js";
import { cleanupCompanyFiles } from "../services/company-decommission/fs-cleanup.js";
import { measureContainedDirectory, pruneEmptySubdirs } from "../services/disk-retention/path-guard.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("company decommission & path-guard Gate 3 safety regressions", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoot = "";
  let prevPaperworkHome: string | undefined;
  let prevInstanceId: string | undefined;

  beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("paperclip-decomm-safety-"); db = createDb(tempDb.connectionString); }, 60_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevPaperworkHome === undefined) delete process.env.PAPERWORK_HOME; else process.env.PAPERWORK_HOME = prevPaperworkHome;
    if (prevInstanceId === undefined) delete process.env.PAPERWORK_INSTANCE_ID; else process.env.PAPERWORK_INSTANCE_ID = prevInstanceId;
    if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
    tempRoot = "";
  });

  async function initTempInstance() {
    prevPaperworkHome = process.env.PAPERWORK_HOME;
    prevInstanceId = process.env.PAPERWORK_INSTANCE_ID;
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pw-safety-"));
    const instanceRoot = path.join(tempRoot, "instances", "default");
    await fs.mkdir(instanceRoot, { recursive: true });
    process.env.PAPERWORK_HOME = tempRoot;
    process.env.PAPERWORK_INSTANCE_ID = "default";
    return instanceRoot;
  }

  it("skips Company A work_product_root in purge mode when it is an ancestor of Company B's work_product_root or a project_workspaces.cwd", async () => {
    const instanceRoot = await initTempInstance();
    const sharedParent = path.join(tempRoot, "shared-root");
    const childBRoot = path.join(sharedParent, "company-b-wp");
    const childProjectCwd = path.join(tempRoot, "parent-ws-wp", "nested-repo");
    const parentWsWp = path.join(tempRoot, "parent-ws-wp");
    const siblingAFile = path.join(sharedParent, "a-only.txt");
    const companyBFile = path.join(childBRoot, "b-keep.txt");
    const projectCwdFile = path.join(childProjectCwd, "repo-keep.txt");

    for (const [f, body] of [[siblingAFile, "a"], [companyBFile, "b"], [projectCwdFile, "repo"]] as const) {
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, body, "utf8");
    }

    const compAId = randomUUID();
    const compBId = randomUUID();
    const compCId = randomUUID();
    const projBId = randomUUID();
    const compDId = randomUUID();
    const symlinkSharedParent = path.join(tempRoot, "symlink-to-shared");
    await fs.symlink(sharedParent, symlinkSharedParent);

    await db.insert(companies).values([
      { id: compAId, name: "Parent A", issuePrefix: `PA${compAId.slice(0, 4).toUpperCase()}`, workProductRoot: sharedParent, requireBoardApprovalForNewAgents: false },
      { id: compBId, name: "Child B", issuePrefix: `CB${compBId.slice(0, 4).toUpperCase()}`, workProductRoot: childBRoot, requireBoardApprovalForNewAgents: false },
      { id: compCId, name: "Parent C", issuePrefix: `PC${compCId.slice(0, 4).toUpperCase()}`, workProductRoot: parentWsWp, requireBoardApprovalForNewAgents: false },
      { id: compDId, name: "Symlink D", issuePrefix: `PD${compDId.slice(0, 4).toUpperCase()}`, workProductRoot: symlinkSharedParent, requireBoardApprovalForNewAgents: false },
    ]);
    await db.insert(projects).values({ id: projBId, companyId: compBId, name: "Proj B" });
    await db.insert(projectWorkspaces).values({ id: randomUUID(), companyId: compBId, projectId: projBId, name: "Repo", cwd: childProjectCwd });

    const receiptA = await decommissionCompany(db, {
      companyId: compAId, mode: "purge", confirmCompanyName: "Parent A",
      actor: { actorType: "user", actorId: "admin" }, instanceRoot,
    });
    expect(receiptA.skippedExternalPaths).toContain(path.resolve(sharedParent));
    expect(await fs.readFile(companyBFile, "utf8")).toBe("b");
    expect(await fs.readFile(siblingAFile, "utf8")).toBe("a");

    const receiptD = await decommissionCompany(db, {
      companyId: compDId, mode: "purge", confirmCompanyName: "Symlink D",
      actor: { actorType: "user", actorId: "admin" }, instanceRoot,
    });
    expect(receiptD.skippedExternalPaths).toContain(path.resolve(symlinkSharedParent));
    expect(await fs.readFile(companyBFile, "utf8")).toBe("b");

    const receiptC = await decommissionCompany(db, {
      companyId: compCId, mode: "purge", confirmCompanyName: "Parent C",
      actor: { actorType: "user", actorId: "admin" }, instanceRoot,
    });
    expect(receiptC.skippedExternalPaths).toContain(path.resolve(parentWsWp));
    expect(await fs.readFile(projectCwdFile, "utf8")).toBe("repo");
  });

  it("synthesizes canonical plugins-manifest.json and copies config.toml under data/audit/company-configs/<id>/", async () => {
    const instanceRoot = await initTempInstance();
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Snap Co", issuePrefix: `SN${companyId.slice(0, 4).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    });
    const codexHome = path.join(instanceRoot, "companies", companyId, "codex-home");
    await fs.mkdir(path.join(codexHome, "plugins", "my-plugin"), { recursive: true });
    await fs.writeFile(path.join(codexHome, "config.toml"), 'model = "gpt-5.4"\n', "utf8");
    await fs.writeFile(path.join(codexHome, "plugins", "my-plugin", "plugin.json"), "{}\n", "utf8");

    const res = await cleanupCompanyFiles(db, companyId, { mode: "archive", dryRun: false, instanceRoot });
    const auditDir = path.join(instanceRoot, "data", "audit", "company-configs", companyId);
    expect(await fs.readFile(path.join(auditDir, "config.toml"), "utf8")).toBe('model = "gpt-5.4"\n');
    const manifest = JSON.parse(await fs.readFile(path.join(auditDir, "plugins-manifest.json"), "utf8"));
    expect(manifest.configTomlPreserved).toBe(true);
    expect(manifest.plugins).toEqual([{ name: "my-plugin", kind: "directory" }]);
    expect(res.preservedConfigPaths).toEqual([path.join(auditDir, "config.toml"), path.join(auditDir, "plugins-manifest.json")]);
  });

  it("handles EACCES non-fatally in fs-cleanup and path-guard walks while continuing sibling files", async () => {
    const instanceRoot = await initTempInstance();
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Eacces Co", issuePrefix: `EA${companyId.slice(0, 4).toUpperCase()}`, requireBoardApprovalForNewAgents: false,
    });

    const storageDir = path.join(instanceRoot, "data", "storage", companyId);
    const lockedDir = path.join(storageDir, "locked-subdir");
    const okFile = path.join(storageDir, "sibling-ok.txt");
    await fs.mkdir(lockedDir, { recursive: true });
    await fs.writeFile(path.join(lockedDir, "secret.txt"), "keep", "utf8");
    await fs.writeFile(okFile, "delete-me", "utf8");

    const realStorage = await fs.realpath(storageDir);
    const origReaddir = fs.readdir.bind(fs);
    const origLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (p: Parameters<typeof fs.readdir>[0], o?: Parameters<typeof fs.readdir>[1]) => {
      if (String(p).endsWith("locked-subdir")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return origReaddir(p, o as never);
    }) as typeof fs.readdir);
    vi.spyOn(fs, "lstat").mockImplementation(async (p) => {
      if (String(p).endsWith("locked-entry")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return origLstat(p);
    });

    await fs.writeFile(path.join(storageDir, "locked-entry"), "x", "utf8");
    const measured = await measureContainedDirectory(realStorage, realStorage);
    expect(measured.files).toBe(1);
    await expect(pruneEmptySubdirs(realStorage, realStorage, false)).resolves.toBeUndefined();

    const fsRes = await cleanupCompanyFiles(db, companyId, { mode: "purge", dryRun: false, instanceRoot });
    expect(fsRes.permissionDeniedPaths.some((p) => p.endsWith("locked-subdir"))).toBe(true);
    expect(fsRes.permissionDeniedPaths.some((p) => p.endsWith("locked-entry"))).toBe(true);
    await expect(fs.stat(okFile)).rejects.toThrow();
  });
});
