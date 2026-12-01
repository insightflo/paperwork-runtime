import type { Db } from "@paperclipai/db";

export type CapturedSqlWrite = { operation: string; table: string; columns: string[]; parameters: unknown[] };
type UnsafeClient = { unsafe: (...args: unknown[]) => unknown };
type BeginClient = UnsafeClient & { begin: (...args: unknown[]) => unknown };

function parseSqlWrites(statement: string, parameters: unknown[]): CapturedSqlWrite[] {
  const pattern = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE(?:\s+TABLE)?)\s+(?:"([A-Za-z_][\w$]*)"|([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)?))/gi;
  return [...statement.matchAll(pattern)].flatMap(match => {
    const operation = match[1]!.toUpperCase().startsWith("INSERT") ? "INSERT"
      : match[1]!.toUpperCase().startsWith("DELETE") ? "DELETE"
        : match[1]!.toUpperCase().startsWith("TRUNCATE") ? "TRUNCATE"
          : match[1]!.toUpperCase().startsWith("MERGE") ? "MERGE" : "UPDATE";
    const end = match.index! + match[0].length;
    if (operation === "UPDATE" && !/^\s+SET\b/i.test(statement.slice(end))) return [];
    const table = (match[2] ?? match[3]!).split(".").at(-1)!;
    const clause = statement.slice(end);
    const columns = operation === "INSERT"
      ? clause.match(/^\s*\(([^)]+)\)/)?.[1]?.split(",").map(value => value.trim().replaceAll('"', "")) ?? []
      : operation === "UPDATE"
        ? (clause.match(/^\s+SET\s+([\s\S]*?)(?:\s+WHERE\b|\s+RETURNING\b|$)/i)?.[1] ?? "")
          .split(",").map(value => value.split("=")[0]!.trim().replaceAll('"', "")).filter(Boolean)
        : [];
    return [{ operation, table, columns, parameters }];
  });
}

export async function captureBoundedSqlWrites<T>(db: Db, action: () => Promise<T>) {
  const writes: CapturedSqlWrite[] = [], failures: string[] = [];
  const capture = (target: UnsafeClient, original: UnsafeClient["unsafe"], args: unknown[]) => {
    const statement = args[0], parameters = Array.isArray(args[1]) ? args[1] as unknown[] : [];
    if (typeof statement !== "string") failures.push("SQL statement was not captured as text");
    else {
      if (statement.length > 4096 || parameters.length > 64 || JSON.stringify(parameters).length > 8192) failures.push("SQL capture limit exceeded");
      else writes.push(...parseSqlWrites(statement, parameters.slice()));
      if (writes.length > 32) failures.push("SQL write count exceeded");
    }
    return Reflect.apply(original, target, args);
  };
  const client = db.$client as unknown as BeginClient;
  const originalUnsafe = client.unsafe;
  const originalBegin = client.begin;
  client.unsafe = (...args: unknown[]) => capture(client, originalUnsafe, args);
  client.begin = (...args: unknown[]) => {
    const callback = args[0];
    if (typeof callback !== "function") return Reflect.apply(originalBegin, client, args);
    const wrapped = (txClient: unknown) => {
      const tx = txClient as UnsafeClient;
      const originalTxUnsafe = tx.unsafe;
      tx.unsafe = (...txArgs: unknown[]) => capture(tx, originalTxUnsafe, txArgs);
      return (callback as (client: unknown) => unknown)(txClient);
    };
    return Reflect.apply(originalBegin, client, [wrapped, ...args.slice(1)]);
  };
  try {
    const value = await action();
    if (failures.length) throw new Error(failures.join(", "));
    return { value, writes };
  } finally {
    client.unsafe = originalUnsafe;
    client.begin = originalBegin;
  }
}

export async function captureSixSupervisions<T>(db: Db, supervise: () => Promise<T>) {
  const sequential: Array<{ value: T; writes: CapturedSqlWrite[] }> = [];
  for (let index = 0; index < 4; index++) sequential.push(await captureBoundedSqlWrites(db, supervise));
  const concurrent = await captureBoundedSqlWrites(db, () => Promise.all([supervise(), supervise()]));
  return { results: [...sequential.map(call => call.value), ...concurrent.value],
    writes: [...sequential.map(call => call.writes), concurrent.writes] };
}
