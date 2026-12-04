import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";

export interface PurgeCompanyDbTableResult {
  table: string;
  deletedRows: number;
}

export interface PurgeCompanyDbResult {
  company: Record<string, unknown> | null;
  tablesDeleted: PurgeCompanyDbTableResult[];
  totalDeletedRows: number;
}

export interface FkConstraintEdge {
  childTable: string;
  parentTable: string;
  deleteAction: string;
  childCols: string[];
  parentCols: string[];
  childNotNulls: boolean[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const BLOCKING_ACTIONS = new Set(["a", "r"]);

function quoteIdent(name: string, kind: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`Unsafe PostgreSQL ${kind} identifier rejected: '${name}'`);
  return `"${name}"`;
}

function parsePgArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string" && value.startsWith("{") && value.endsWith("}")) {
    return value.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

async function introspectPublicForeignKeys(tx: Pick<Db, "execute">): Promise<FkConstraintEdge[]> {
  const res = await tx.execute(sql`
    SELECT src.relname AS child_table, tgt.relname AS parent_table, c.confdeltype::text AS delete_action,
      ARRAY(SELECT a.attname FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS child_cols,
      ARRAY(SELECT a.attname FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS parent_cols,
      ARRAY(SELECT a.attnotnull FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS child_not_nulls
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class tgt ON tgt.oid = c.confrelid
    JOIN pg_namespace ns ON ns.oid = src.relnamespace
    WHERE c.contype = 'f' AND ns.nspname = 'public' AND src.relkind IN ('r', 'p') AND tgt.relkind IN ('r', 'p')
  `);
  return extractRows(res).map((row) => ({
    childTable: String(row.child_table),
    parentTable: String(row.parent_table),
    deleteAction: String(row.delete_action),
    childCols: parsePgArray(row.child_cols),
    parentCols: parsePgArray(row.parent_cols),
    childNotNulls: parsePgArray(row.child_not_nulls).map((v) => v === "true" || v === "t"),
  }));
}

export function buildCompanyPurgePlan(fks: readonly FkConstraintEdge[]) {
  const companyFkByTable = new Map<string, string>();
  for (const fk of fks) {
    if (fk.parentTable === "companies" && fk.childTable !== "companies" && fk.parentCols.length === 1 && fk.parentCols[0] === "id" && fk.childCols.length === 1) {
      const col = fk.childCols[0]!;
      const prev = companyFkByTable.get(fk.childTable);
      if (!prev || col === "company_id") companyFkByTable.set(fk.childTable, col);
    }
  }

  const targetTables = new Set<string>();
  for (const fk of fks) {
    if (!BLOCKING_ACTIONS.has(fk.deleteAction) || fk.childTable === "companies") continue;
    if (fk.parentTable === "companies") targetTables.add(fk.childTable);
    if (companyFkByTable.has(fk.parentTable) && companyFkByTable.has(fk.childTable)) targetTables.add(fk.childTable);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const fk of fks) {
      if (fk.childTable === "companies" || fk.childTable === fk.parentTable) continue;
      if ((BLOCKING_ACTIONS.has(fk.deleteAction) || fk.deleteAction === "c") && targetTables.has(fk.childTable) && companyFkByTable.has(fk.parentTable) && !targetTables.has(fk.parentTable) && fk.parentTable !== "companies") {
        targetTables.add(fk.parentTable);
        changed = true;
      }
      if (BLOCKING_ACTIONS.has(fk.deleteAction) && targetTables.has(fk.parentTable) && companyFkByTable.has(fk.childTable) && !targetTables.has(fk.childTable)) {
        targetTables.add(fk.childTable);
        changed = true;
      }
    }
  }

  const edges = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const tbl of targetTables) {
    edges.set(tbl, new Set());
    inDegree.set(tbl, 0);
  }
  for (const fk of fks) {
    if (fk.childTable === fk.parentTable) continue;
    if (!BLOCKING_ACTIONS.has(fk.deleteAction) && fk.deleteAction !== "c") continue;
    if (!targetTables.has(fk.childTable) || !targetTables.has(fk.parentTable)) continue;
    const adj = edges.get(fk.childTable)!;
    if (!adj.has(fk.parentTable)) {
      adj.add(fk.parentTable);
      inDegree.set(fk.parentTable, (inDegree.get(fk.parentTable) ?? 0) + 1);
    }
  }

  const queue = [...targetTables].filter((t) => (inDegree.get(t) ?? 0) === 0).sort();
  const orderedTables: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    orderedTables.push(current);
    for (const parent of edges.get(current) ?? []) {
      const next = (inDegree.get(parent) ?? 0) - 1;
      inDegree.set(parent, next);
      if (next === 0) {
        queue.push(parent);
        queue.sort();
      }
    }
  }
  if (orderedTables.length !== targetTables.size) {
    const remaining = [...targetTables].filter((t) => !orderedTables.includes(t)).sort();
    throw new Error(`Topological FK purge cycle detected among tables: ${remaining.join(", ")}`);
  }

  const selfNullableColsByTable = new Map<string, string[]>();
  for (const fk of fks) {
    if (fk.childTable !== fk.parentTable || !BLOCKING_ACTIONS.has(fk.deleteAction) || !targetTables.has(fk.childTable)) continue;
    const nullableCols = fk.childCols.filter((_, idx) => fk.childNotNulls[idx] === false);
    if (nullableCols.length === 0) continue;
    const existing = selfNullableColsByTable.get(fk.childTable) ?? [];
    for (const col of nullableCols) {
      if (!existing.includes(col)) existing.push(col);
    }
    selfNullableColsByTable.set(fk.childTable, existing);
  }

  return { orderedTables, companyFkByTable, selfNullableColsByTable };
}

export async function purgeCompanyDbRowsInTx(
  tx: Pick<Db, "execute">,
  companyId: string,
): Promise<PurgeCompanyDbResult> {
  if (!UUID_RE.test(companyId)) return { company: null, tablesDeleted: [], totalDeletedRows: 0 };
  const existing = extractRows(await tx.execute(sql`SELECT id FROM public.companies WHERE id = ${companyId}::uuid LIMIT 1`));
  if (existing.length === 0) return { company: null, tablesDeleted: [], totalDeletedRows: 0 };

  const fks = await introspectPublicForeignKeys(tx);
  const { orderedTables, companyFkByTable, selfNullableColsByTable } = buildCompanyPurgePlan(fks);
  const tablesDeleted: PurgeCompanyDbTableResult[] = [];
  let totalDeletedRows = 0;

  for (const table of orderedTables) {
    const companyCol = companyFkByTable.get(table);
    if (!companyCol) throw new Error(`Table '${table}' lacks a direct company FK column for purge`);
    const qTable = quoteIdent(table, "table");
    const qCompanyCol = quoteIdent(companyCol, "column");
    const selfNullableCols = selfNullableColsByTable.get(table) ?? [];
    if (selfNullableCols.length > 0) {
      const setSql = selfNullableCols.map((c) => `${quoteIdent(c, "column")} = NULL`).join(", ");
      const notNullSql = selfNullableCols.map((c) => `${quoteIdent(c, "column")} IS NOT NULL`).join(" OR ");
      await tx.execute(sql`
        UPDATE public.${sql.raw(qTable)} SET ${sql.raw(setSql)}
        WHERE ${sql.raw(qCompanyCol)} = ${companyId}::uuid AND (${sql.raw(notNullSql)})
      `);
    }
    const delRes = await tx.execute(sql`
      WITH deleted AS (
        DELETE FROM public.${sql.raw(qTable)} WHERE ${sql.raw(qCompanyCol)} = ${companyId}::uuid RETURNING 1
      ) SELECT count(*)::int AS cnt FROM deleted
    `);
    const deletedRows = Number(extractRows(delRes)[0]?.cnt ?? 0);
    if (deletedRows > 0) {
      tablesDeleted.push({ table, deletedRows });
      totalDeletedRows += deletedRows;
    }
  }

  const companyRes = await tx.execute(sql`DELETE FROM public.companies WHERE id = ${companyId}::uuid RETURNING *`);
  const companyRow = extractRows(companyRes)[0] ?? null;
  if (companyRow) {
    tablesDeleted.push({ table: "companies", deletedRows: 1 });
    totalDeletedRows += 1;
  }
  return { company: companyRow, tablesDeleted, totalDeletedRows };
}
