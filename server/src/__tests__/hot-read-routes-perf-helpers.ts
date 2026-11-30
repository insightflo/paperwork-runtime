import express from "express";
import { vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";

export type DeferredQuery = {
  chain: Record<string, unknown>;
  resolve: (rows: unknown[]) => void;
  reject: (error: unknown) => void;
  limitValues: number[];
};

function createDeferredQuery(): DeferredQuery {
  let resolvePromise!: (rows: unknown[]) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<unknown[]>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const limitValues: number[] = [];
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    groupBy: () => chain,
    limit: (value: number) => {
      limitValues.push(value);
      return chain;
    },
    then: promise.then.bind(promise),
    catch: promise.catch.bind(promise),
    finally: promise.finally.bind(promise),
  };
  return { chain, resolve: resolvePromise, reject: rejectPromise, limitValues };
}

export function createFakeDb() {
  const queries: DeferredQuery[] = [];
  const makeQuery = () => {
    const query = createDeferredQuery();
    queries.push(query);
    return query.chain;
  };
  const select = vi.fn(makeQuery);
  const selectDistinctOn = vi.fn(makeQuery);
  return {
    db: { select, selectDistinctOn } as unknown as Db,
    queries,
    select,
    selectDistinctOn,
  };
}

export function resolveAll(queries: DeferredQuery[], rows: unknown[] = []) {
  for (const query of queries.splice(0)) query.resolve(rows);
}

export function createSidebarApp(db: Db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = {
      type: "board",
      source: "local_implicit",
      userId: "local-operator",
    } as typeof req.actor;
    next();
  });
  app.use("/api", sidebarBadgeRoutes(db));
  return app;
}
