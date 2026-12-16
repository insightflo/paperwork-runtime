import { describe, expect, it } from "vitest";
import {
  createSharedTableStore,
  globalSharedTableStore,
  type SharedTableColumn,
} from "../services/agent-shared-tables.js";

// [Stage 30 Wave D / Worker 3] 검증 초점: shared table 스키마/타입/회사 격리 규칙의 fail-closed.

const C1 = "company-1";
const C2 = "company-2";
const COLUMNS: SharedTableColumn[] = [
  { name: "title", type: "string", required: true },
  { name: "score", type: "number" },
  { name: "published", type: "boolean" },
  { name: "meta", type: "json" },
];

function makeStore() {
  const store = createSharedTableStore();
  store.createTable(C1, { name: "notes", columns: COLUMNS });
  return store;
}

describe("agent shared tables", () => {
  it("creates tables with generated ids and lists them per company", () => {
    const store = makeStore();
    const defs = store.listTables(C1);
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ companyId: C1, name: "notes", columns: COLUMNS });
    expect(typeof defs[0]!.id).toBe("string");
    expect(typeof defs[0]!.createdAt).toBe("string");
    expect(store.listTables(C2)).toEqual([]);
  });
  it("rejects invalid table/column identifiers and duplicate columns", () => {
    const store = createSharedTableStore();
    expect(() => store.createTable(C1, { name: "bad name!", columns: COLUMNS })).toThrow(/identifier/);
    expect(() => store.createTable(C1, { name: "ok", columns: [{ name: "has space", type: "string" }] })).toThrow(/identifier/);
    expect(() => store.createTable(C1, { name: "x".repeat(65), columns: COLUMNS })).toThrow(/identifier/);
    expect(() => store.createTable(C1, { name: "", columns: COLUMNS })).toThrow(/identifier/);
    const dupes: SharedTableColumn[] = [{ name: "a", type: "string" }, { name: "a", type: "number" }];
    expect(() => store.createTable(C1, { name: "t", columns: dupes })).toThrow(/duplicate/i);
  });
  it("enforces table name uniqueness per company but allows the same name in another company", () => {
    const store = makeStore();
    expect(() => store.createTable(C1, { name: "notes", columns: COLUMNS })).toThrow(/already exists/);
    expect(() => store.createTable(C2, { name: "notes", columns: COLUMNS })).not.toThrow();
  });
  it("upserts rows with agent attribution and overwrites an existing key", () => {
    const store = makeStore();
    const row = store.upsertRow(C1, "notes", { key: "n1", values: { title: "hello", meta: { a: [1] } }, agentId: "agent-9" });
    expect(row).toMatchObject({ key: "n1", updatedByAgentId: "agent-9" });
    expect(typeof row.updatedAt).toBe("string");
    store.upsertRow(C1, "notes", { key: "n1", values: { title: "v2" }, agentId: "a2" });
    const rows = store.queryRows(C1, "notes");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.values).toEqual({ title: "v2" });
    expect(rows[0]!.updatedByAgentId).toBe("a2");
  });
  it("fails closed on unknown columns, type mismatches, and missing required values", () => {
    const store = makeStore();
    const up = (values: Record<string, unknown>) => store.upsertRow(C1, "notes", { key: "k", values });
    expect(() => up({ title: "t", ghost: 1 })).toThrow(/unknown column/i);
    expect(() => up({ title: "t", score: "10" })).toThrow(/type/);
    expect(() => up({ title: 7 })).toThrow(/type/);
    expect(() => up({ title: "t", published: "yes" })).toThrow(/type/);
    expect(() => up({ title: "t", meta: () => 1 })).toThrow(/type/);
    expect(() => up({ score: 1 })).toThrow(/required/i);
  });
  it("queries with exact-match (scalar and json deep), deterministic key ordering, and limit", () => {
    const store = makeStore();
    for (const [key, score] of [["b", 2], ["a", 1], ["c", 2]] as const) {
      store.upsertRow(C1, "notes", { key, values: { title: `t-${key}`, score } });
    }
    const keys = (opts?: { where?: Record<string, unknown>; limit?: number }) =>
      store.queryRows(C1, "notes", opts).map((r) => r.key);
    expect(keys()).toEqual(["a", "b", "c"]);
    expect(keys({ where: { score: 2 } })).toEqual(["b", "c"]);
    expect(keys({ where: { title: "t-a" } })).toEqual(["a"]);
    expect(keys({ limit: 2 })).toEqual(["a", "b"]);
    expect(() => store.queryRows(C1, "notes", { where: { ghost: 1 } })).toThrow(/unknown column/i);
    store.upsertRow(C1, "notes", { key: "j1", values: { title: "x", meta: { tag: "hot" } } });
    store.upsertRow(C1, "notes", { key: "j2", values: { title: "y", meta: { tag: "cold" } } });
    expect(keys({ where: { meta: { tag: "hot" } } })).toEqual(["j1"]);
  });
  it("enforces company isolation and deleteRow semantics", () => {
    const store = makeStore();
    store.upsertRow(C1, "notes", { key: "n1", values: { title: "secret" } });
    expect(() => store.upsertRow(C2, "notes", { key: "n1", values: { title: "x" } })).toThrow(/not found/i);
    expect(() => store.queryRows(C2, "notes")).toThrow(/not found/i);
    expect(store.deleteRow(C2, "notes", "n1")).toBe(false);
    store.createTable(C2, { name: "notes", columns: COLUMNS });
    expect(store.queryRows(C2, "notes")).toEqual([]);
    expect(store.deleteRow(C1, "notes", "n1")).toBe(true);
    expect(store.deleteRow(C1, "notes", "n1")).toBe(false);
  });
  it("exposes a functional global singleton independent of fresh stores", () => {
    globalSharedTableStore.createTable("company-global", { name: "greetz", columns: [{ name: "v", type: "string" }] });
    globalSharedTableStore.upsertRow("company-global", "greetz", { key: "g1", values: { v: "hi" } });
    expect(globalSharedTableStore.queryRows("company-global", "greetz").map((r) => r.key)).toEqual(["g1"]);
    expect(createSharedTableStore().listTables("company-global")).toEqual([]);
  });
});
