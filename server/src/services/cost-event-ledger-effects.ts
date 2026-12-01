import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companies, costEvents } from "@paperclipai/db";
import { budgetService, type BudgetServiceHooks } from "./budgets.js";

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

async function getMonthlySpendTotal(
  db: Db,
  scope: { companyId: string; agentId?: string | null },
) {
  const { start, end } = currentUtcMonthWindow();
  const conditions = [
    eq(costEvents.companyId, scope.companyId),
    gte(costEvents.occurredAt, start),
    lt(costEvents.occurredAt, end),
  ];
  if (scope.agentId) conditions.push(eq(costEvents.agentId, scope.agentId));
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${costEvents.costCents}), 0)::int` })
    .from(costEvents)
    .where(and(...conditions));
  return Number(row?.total ?? 0);
}

export async function applyCostEventLedgerEffects(
  db: Db,
  budgetHooks: BudgetServiceHooks,
  companyId: string,
  event: typeof costEvents.$inferSelect,
): Promise<void> {
  const [agentMonthSpend, companyMonthSpend] = await Promise.all([
    getMonthlySpendTotal(db, { companyId, agentId: event.agentId }),
    getMonthlySpendTotal(db, { companyId }),
  ]);

  await db
    .update(agents)
    .set({ spentMonthlyCents: agentMonthSpend, updatedAt: new Date() })
    .where(eq(agents.id, event.agentId));
  await db
    .update(companies)
    .set({ spentMonthlyCents: companyMonthSpend, updatedAt: new Date() })
    .where(eq(companies.id, companyId));
  await budgetService(db, budgetHooks).evaluateCostEvent(event);
}
