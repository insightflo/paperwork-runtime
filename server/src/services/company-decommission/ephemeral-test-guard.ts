import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companies } from "@paperclipai/db";
import { resolveEffectiveInstanceRoot } from "../disk-retention/artifact-resolver.js";
import { purgeCompanyDbRowsInTx } from "./db-purge.js";
import { decommissionCompany } from "./index.js";

export interface CompanyAndSandboxSnapshot {
  companyCount: number;
  sandboxDirCount: number;
  workspaceDirCount: number;
  companyIds: string[];
  sandboxDirs: string[];
  workspaceDirs: string[];
}

export interface EphemeralTestCompanyContext {
  companyId: string;
  companyName: string;
  issuePrefix: string;
  instanceRoot: string;
  sandboxDir: string;
}

export interface WithEphemeralTestCompanyOptions {
  name?: string;
  issuePrefix?: string;
  workProductRoot?: string | null;
  instanceRoot?: string;
  env?: NodeJS.ProcessEnv;
  createSandboxDir?: boolean;
  assertInvariant?: boolean;
}

async function listSubdirNames(dirPath: string): Promise<string[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

export async function captureCompanyAndSandboxSnapshot(
  db: Db,
  opts?: { instanceRoot?: string; env?: NodeJS.ProcessEnv },
): Promise<CompanyAndSandboxSnapshot> {
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts?.instanceRoot, env: opts?.env });
  const companyIds = (await db.select({ id: companies.id }).from(companies)).map((r) => r.id).sort();
  const sandboxDirs = await listSubdirNames(path.join(instanceRoot, "companies"));
  const workspaceDirs = await listSubdirNames(path.join(instanceRoot, "workspaces"));
  return {
    companyCount: companyIds.length,
    sandboxDirCount: sandboxDirs.length,
    workspaceDirCount: workspaceDirs.length,
    companyIds,
    sandboxDirs,
    workspaceDirs,
  };
}

export function assertCompanyAndSandboxCountInvariant(
  before: CompanyAndSandboxSnapshot,
  after: CompanyAndSandboxSnapshot,
): void {
  const checks: Array<[string, number, number, string[], string[]]> = [
    ["companyCount", before.companyCount, after.companyCount, before.companyIds, after.companyIds],
    ["sandboxDirCount", before.sandboxDirCount, after.sandboxDirCount, before.sandboxDirs, after.sandboxDirs],
    ["workspaceDirCount", before.workspaceDirCount, after.workspaceDirCount, before.workspaceDirs, after.workspaceDirs],
  ];
  const errors = checks
    .filter(([, bCount, aCount]) => aCount !== bCount)
    .map(([label, bCount, aCount, bList, aList]) => {
      const leaked = aList.filter((id) => !bList.includes(id));
      return `${label} changed (${bCount} -> ${aCount}); leaked=[${leaked.join(", ")}]`;
    });
  if (errors.length > 0) throw new Error(`Ephemeral test company invariant violated: ${errors.join("; ")}`);
}

export async function withEphemeralTestCompany<T>(
  db: Db,
  opts: WithEphemeralTestCompanyOptions,
  fn: (ctx: EphemeralTestCompanyContext) => Promise<T>,
): Promise<T> {
  const instanceRoot = resolveEffectiveInstanceRoot({ instanceRoot: opts.instanceRoot, env: opts.env });
  const before = await captureCompanyAndSandboxSnapshot(db, { instanceRoot, env: opts.env });
  const companyId = randomUUID();
  const shortHex = companyId.replaceAll("-", "").slice(0, 8).toUpperCase();
  const companyName = opts.name ?? `Ephemeral Test ${shortHex}`;
  const issuePrefix = opts.issuePrefix ?? `ET${shortHex.slice(0, 6)}`;
  const sandboxDir = path.join(instanceRoot, "companies", companyId);

  await db.insert(companies).values({
    id: companyId, name: companyName, issuePrefix,
    workProductRoot: opts.workProductRoot ?? null, requireBoardApprovalForNewAgents: false,
  });
  if (opts.createSandboxDir !== false) await fs.mkdir(sandboxDir, { recursive: true });

  let fnErr: unknown = null;
  let hasFnErr = false;
  let result!: T;
  try {
    result = await fn({ companyId, companyName, issuePrefix, instanceRoot, sandboxDir });
  } catch (err) {
    fnErr = err;
    hasFnErr = true;
  }

  try {
    const stillExists = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).limit(1);
    if (stillExists.length > 0) {
      await decommissionCompany(db, {
        companyId, mode: "purge", confirmCompanyName: companyName, dryRun: false, cancelInFlightRuns: true,
        reason: "ephemeral_test_teardown", actor: { actorType: "system", actorId: "ephemeral-test-guard" },
        ephemeral: true, instanceRoot, env: opts.env,
      });
    } else {
      await fs.rm(sandboxDir, { recursive: true, force: true });
    }
  } catch (teardownErr) {
    await db.transaction((tx) => purgeCompanyDbRowsInTx(tx, companyId)).catch(() => undefined);
    await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    if (!hasFnErr) throw teardownErr;
  }

  if (opts.assertInvariant !== false) {
    const after = await captureCompanyAndSandboxSnapshot(db, { instanceRoot, env: opts.env });
    try { assertCompanyAndSandboxCountInvariant(before, after); } catch (invErr) { if (!hasFnErr) throw invErr; }
  }
  if (hasFnErr) throw fnErr;
  return result;
}
