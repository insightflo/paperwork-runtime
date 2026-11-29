import { eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companies, projects } from "@paperclipai/db";
import type { BudgetScopeType } from "@paperclipai/shared";
import { notFound } from "../errors.js";

export type BudgetScopeRecord = {
  companyId: string;
  name: string;
  paused: boolean;
  pauseReason: "manual" | "budget" | "system" | null;
};

export type BudgetScopeRef = {
  scopeType: BudgetScopeType;
  scopeId: string;
};

type CompanyScopeRow = {
  companyId: string;
  name: string;
  status: string;
  pauseReason: string | null;
  pausedAt: Date | null;
};

type AgentScopeRecordRow = {
  companyId: string;
  name: string;
  status: string;
  pauseReason: string | null;
};

type AgentScopeRow = AgentScopeRecordRow & {
  id: string;
};

type ProjectScopeRecordRow = {
  companyId: string;
  name: string;
  pauseReason: string | null;
  pausedAt: Date | null;
};

type ProjectScopeRow = ProjectScopeRecordRow & {
  id: string;
};

export function budgetScopeRecordKey(scopeType: BudgetScopeType, scopeId: string) {
  return `${scopeType}:${scopeId}`;
}

function scopeNotFound(scopeType: BudgetScopeType) {
  if (scopeType === "company") return notFound("Company not found");
  if (scopeType === "agent") return notFound("Agent not found");
  return notFound("Project not found");
}

function companyScopeRecord(row: CompanyScopeRow): BudgetScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: row.status === "paused" || Boolean(row.pausedAt),
    pauseReason: (row.pauseReason as BudgetScopeRecord["pauseReason"]) ?? null,
  };
}

function agentScopeRecord(row: AgentScopeRecordRow): BudgetScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: row.status === "paused",
    pauseReason: (row.pauseReason as BudgetScopeRecord["pauseReason"]) ?? null,
  };
}

function projectScopeRecord(row: ProjectScopeRecordRow): BudgetScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: Boolean(row.pausedAt),
    pauseReason: (row.pauseReason as BudgetScopeRecord["pauseReason"]) ?? null,
  };
}

export async function resolveScopeRecord(
  db: Db,
  scopeType: BudgetScopeType,
  scopeId: string,
): Promise<BudgetScopeRecord> {
  if (scopeType === "company") {
    const row = await db
      .select({
        companyId: companies.id,
        name: companies.name,
        status: companies.status,
        pauseReason: companies.pauseReason,
        pausedAt: companies.pausedAt,
      })
      .from(companies)
      .where(eq(companies.id, scopeId))
      .then((rows) => rows[0] ?? null);
    if (!row) throw scopeNotFound(scopeType);
    return companyScopeRecord(row);
  }

  if (scopeType === "agent") {
    const row = await db
      .select({
        companyId: agents.companyId,
        name: agents.name,
        status: agents.status,
        pauseReason: agents.pauseReason,
      })
      .from(agents)
      .where(eq(agents.id, scopeId))
      .then((rows) => rows[0] ?? null);
    if (!row) throw scopeNotFound(scopeType);
    return agentScopeRecord(row);
  }

  const row = await db
    .select({
      companyId: projects.companyId,
      name: projects.name,
      pauseReason: projects.pauseReason,
      pausedAt: projects.pausedAt,
    })
    .from(projects)
    .where(eq(projects.id, scopeId))
    .then((rows) => rows[0] ?? null);
  if (!row) throw scopeNotFound(scopeType);
  return projectScopeRecord(row);
}

export async function resolveScopeRecords(db: Db, refs: BudgetScopeRef[]) {
  const idsByType: Record<BudgetScopeType, Set<string>> = {
    company: new Set<string>(),
    agent: new Set<string>(),
    project: new Set<string>(),
  };
  for (const ref of refs) {
    idsByType[ref.scopeType].add(ref.scopeId);
  }

  const companyIds = [...idsByType.company];
  const agentIds = [...idsByType.agent];
  const projectIds = [...idsByType.project];

  const [companyRows, agentRows, projectRows] = await Promise.all([
    companyIds.length > 0
      ? db
        .select({
          companyId: companies.id,
          name: companies.name,
          status: companies.status,
          pauseReason: companies.pauseReason,
          pausedAt: companies.pausedAt,
        })
        .from(companies)
        .where(inArray(companies.id, companyIds))
      : Promise.resolve<CompanyScopeRow[]>([]),
    agentIds.length > 0
      ? db
        .select({
          id: agents.id,
          companyId: agents.companyId,
          name: agents.name,
          status: agents.status,
          pauseReason: agents.pauseReason,
        })
        .from(agents)
        .where(inArray(agents.id, agentIds))
      : Promise.resolve<AgentScopeRow[]>([]),
    projectIds.length > 0
      ? db
        .select({
          id: projects.id,
          companyId: projects.companyId,
          name: projects.name,
          pauseReason: projects.pauseReason,
          pausedAt: projects.pausedAt,
        })
        .from(projects)
        .where(inArray(projects.id, projectIds))
      : Promise.resolve<ProjectScopeRow[]>([]),
  ]);

  const records = new Map<string, BudgetScopeRecord>();
  for (const row of companyRows) {
    records.set(budgetScopeRecordKey("company", row.companyId), companyScopeRecord(row));
  }
  for (const row of agentRows) {
    records.set(budgetScopeRecordKey("agent", row.id), agentScopeRecord(row));
  }
  for (const row of projectRows) {
    records.set(budgetScopeRecordKey("project", row.id), projectScopeRecord(row));
  }
  return records;
}

export function requireScopeRecord(
  records: Map<string, BudgetScopeRecord>,
  scopeType: BudgetScopeType,
  scopeId: string,
) {
  const record = records.get(budgetScopeRecordKey(scopeType, scopeId));
  if (!record) throw scopeNotFound(scopeType);
  return record;
}
