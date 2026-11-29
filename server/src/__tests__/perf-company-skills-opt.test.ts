import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { logActivity } from "../services/activity-log.js";
import { companySkillService } from "../services/company-skills.js";

const mocks = vi.hoisted(() => ({
  getGeneral: vi.fn(async () => ({ censorUsernameInLogs: false })),
  publishLiveEvent: vi.fn(),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getGeneral: mocks.getGeneral }),
}));

vi.mock("../services/live-events.js", () => ({
  publishLiveEvent: mocks.publishLiveEvent,
}));

vi.mock("../services/agents.js", () => ({
  agentService: () => ({
    list: async () => [],
    update: async () => null,
  }),
  mergeAgentConfig: (agent: { adapterConfig?: Record<string, unknown> }) => agent.adapterConfig ?? {},
}));

vi.mock("../services/projects.js", () => ({
  projectService: () => ({}),
}));

vi.mock("../services/secrets.js", () => ({
  secretService: () => ({}),
}));

type CompanySkillTestRow = {
  id: string;
  companyId: string;
  key: string;
  slug: string;
  name: string;
  description: string | null;
  markdown: string;
  sourceType: string;
  sourceLocator: string | null;
  sourceRef: string | null;
  trustLevel: string;
  compatibility: string;
  fileInventory: Array<Record<string, unknown>>;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
};

const cleanupDirs = new Set<string>();
const originalPaperclipHome = process.env.PAPERCLIP_HOME;

async function makeTempDir(prefix: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanupDirs.add(dir);
  return dir;
}

function makeActivityDb() {
  const values = vi.fn(async () => undefined);
  const insert = vi.fn(() => ({ values }));
  return { db: { insert } as unknown as Db, values };
}

function makeCompanySkillsDb() {
  const rows: CompanySkillTestRow[] = [];
  let selectCount = 0;
  const rowsQuery = (result: CompanySkillTestRow[]) => {
    const query: Record<string, unknown> = {
      then: (onFulfilled: (rows: CompanySkillTestRow[]) => unknown, onRejected?: unknown) =>
        Promise.resolve(result).then(onFulfilled, onRejected as never),
    };
    for (const link of ["where", "orderBy", "limit"]) query[link] = () => query;
    return query as never;
  };
  const db = {
    select: () => {
      selectCount += 1;
      return { from: () => rowsQuery(rows.map((row) => ({ ...row }))) };
    },
    insert: () => ({
      values: (values: Partial<CompanySkillTestRow>) => ({
        returning: () => {
          const row = {
            id: `skill-${rows.length + 1}`,
            createdAt: new Date(),
            ...values,
          } as CompanySkillTestRow;
          rows.push(row);
          return rowsQuery([row]);
        },
      }),
    }),
    update: () => ({
      set: (values: Partial<CompanySkillTestRow>) => ({
        where: () => ({
          returning: () => {
            const index = rows.findIndex((row) => row.key === values.key);
            if (index >= 0) rows[index] = { ...rows[index]!, ...values } as CompanySkillTestRow;
            return rowsQuery(index >= 0 ? [rows[index]!] : []);
          },
        }),
      }),
    }),
    delete: () => ({ where: () => rowsQuery([]) }),
  } as unknown as Db;
  return {
    db,
    rows,
    selectCount: () => selectCount,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
  else process.env.PAPERCLIP_HOME = originalPaperclipHome;
  await Promise.all(Array.from(cleanupDirs, (dir) => fs.rm(dir, { recursive: true, force: true })));
  cleanupDirs.clear();
});

describe("activity log redaction fanout", () => {
  it("reads redaction settings once and writes the same details it publishes", async () => {
    const { db, values } = makeActivityDb();

    await logActivity(db, {
      companyId: "company-1",
      actorType: "system",
      actorId: "perf-test",
      action: "perf.tested",
      entityType: "company",
      entityId: "company-1",
      details: { note: "ordinary detail" },
    });

    expect(mocks.getGeneral).toHaveBeenCalledTimes(1);
    const inserted = values.mock.calls[0]?.[0] as { details?: unknown };
    expect(inserted.details).toEqual({ note: "ordinary detail" });
    expect(mocks.publishLiveEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: "activity.logged",
      payload: expect.objectContaining({ details: inserted.details }),
    }));
  });

  it("does not read instance settings when there are no details to redact", async () => {
    const { db, values } = makeActivityDb();

    await logActivity(db, {
      companyId: "company-1",
      actorType: "system",
      actorId: "perf-test",
      action: "perf.tested",
      entityType: "company",
      entityId: "company-1",
    });

    expect(mocks.getGeneral).not.toHaveBeenCalled();
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ details: null }));
  });
});

describe("company skill import upsert batching", () => {
  it("keeps in-batch duplicate key behavior while bounding lookup queries", async () => {
    process.env.PAPERCLIP_HOME = await makeTempDir("paperclip-skill-perf-home-");
    const { db, rows, selectCount } = makeCompanySkillsDb();
    const markdown = (name: string) => `---\nname: ${name}\nkey: shared/duplicate\n---\n\n# ${name}\n`;

    const result = await companySkillService(db).importPackageFiles("company-1", {
      "alpha/SKILL.md": markdown("Alpha"),
      "beta/SKILL.md": markdown("Beta"),
    });

    const duplicateRows = rows.filter((row) => row.key === "shared/duplicate");
    expect(result).toHaveLength(2);
    expect(duplicateRows).toHaveLength(1);
    expect(duplicateRows[0]).toMatchObject({ name: "Beta", slug: "beta" });
    expect(selectCount()).toBeLessThanOrEqual(6);
  });
});
