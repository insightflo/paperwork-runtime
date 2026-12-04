import { createDb, instanceSettings, type Db } from "@paperclipai/db";
import { patchInstanceGeneralSettingsSchema } from "@paperclipai/shared";
import { hiddenModelsSchema, promptCacheTtlSchema, providerAccountPoolStrategySchema } from "@paperclipai/shared/validators/instance";
import { afterAll, beforeAll, expect, it } from "vitest";
import { instanceSettingsService } from "../services/instance-settings.js";
import {
  filterVisibleModels,
  INTRADAY_WINDOW_LIMIT_MINS,
  pickPoolAccount,
  STICKY_RESET_HYSTERESIS_SEC,
  type AccountUsageWindow,
  type PoolCandidate,
  type PoolStrategy,
} from "../services/provider-account-pool.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const NOW = 5_000_000;
const MULTIDAY_MINS = INTRADAY_WINDOW_LIMIT_MINS + 60;

const win = (usedPercent: number, windowDurationMins: number | null, resetsInSec: number | null): AccountUsageWindow => ({
  usedPercent,
  windowDurationMins,
  resetsAtEpochSec: resetsInSec === null ? null : NOW + resetsInSec,
});
const acct = (accountId: string, primary: AccountUsageWindow | null, secondary: AccountUsageWindow | null = null): PoolCandidate =>
  ({ accountId, ...(primary ? { primary } : {}), ...(secondary ? { secondary } : {}) });
const pick = (
  candidates: readonly PoolCandidate[],
  opts: { currentAccountId?: string; strategy?: PoolStrategy } = {},
) => pickPoolAccount({ candidates, nowEpochSec: NOW, ...opts });

let db: Db;
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("account-pool-policy-");
  db = createDb(tempDb.connectionString);
});

afterAll(async () => {
  await tempDb.cleanup();
});

it("selects pool accounts using Paperwork headroom reserves, hysteresis, and rotation strategies", () => {
  const pool = [
    acct("a", win(88, 300, 1200)), // 12% left vs 12% intraday reserve -> ineligible
    acct("b", win(50, 300, 1800), win(94, MULTIDAY_MINS, 7200)), // secondary 6% left vs 6% multiday reserve -> ineligible
    acct("c", win(40, 300, 2400), win(50, MULTIDAY_MINS, 7200)), // eligible (60% / 50% left)
    acct("d", win(30, 300, 1500)), // eligible and resets sooner
  ];
  expect(pick(pool)).toBe("d");

  // Sticky hysteresis (300s) keeps current eligible account when reset difference < 300s
  const close = [
    acct("a", win(20, 300, 1000)),
    acct("b", win(20, 300, 1000 + STICKY_RESET_HYSTERESIS_SEC - 10)),
  ];
  expect(pick(close, { currentAccountId: "b" })).toBe("b");
  expect(pick(close, { currentAccountId: "a" })).toBe("a");

  // Expired window resets remainingPct to 100% so an expired window is eligible again
  const expiredPool = [
    acct("b", win(95, 300, 900)), // 5% left < 12% reserve -> ineligible
    acct("a", win(99, 300, -5)), // expired -> treated as 100% remaining -> eligible
  ];
  expect(pick(expiredPool)).toBe("a");

  // Round-robin advances across eligible candidates; manual respects currentAccountId
  const fresh = [acct("a", win(10, 300, 900)), acct("b", win(89, 300, 900)), acct("c", win(20, 300, 1200))];
  expect(pick(fresh, { currentAccountId: "a", strategy: "round_robin" })).toBe("c");
  expect(pick(fresh, { currentAccountId: "c", strategy: "round_robin" })).toBe("a");
  expect(pick(fresh, { currentAccountId: "c", strategy: "manual" })).toBe("c");
  expect(pick(fresh, { strategy: "manual" })).toBe("a");
  expect(pick(fresh, { currentAccountId: "missing", strategy: "manual" })).toBe("a");
  expect(pickPoolAccount({ candidates: [] })).toBe(null);

  // Saturated pool falls back to highest remainingPct, preserving current on ties
  const saturated = [acct("a", win(95, 300, 600)), acct("b", win(92, 300, 900)), acct("c", win(92, 300, 1200))];
  expect(pick(saturated, { currentAccountId: "c" })).toBe("c");
  expect(pick(saturated, { currentAccountId: "a" })).toBe("b");
});

it("filters hidden models with case-insensitive trimmed exact match", () => {
  expect(filterVisibleModels([" gpt-4 ", "GPT-4o", "claude"], ["gpt-4", " CLAUDE "])).toEqual(["GPT-4o"]);
  expect(filterVisibleModels(["m1", "m2"], [])).toEqual(["m1", "m2"]);
  expect(filterVisibleModels(["m1"], undefined)).toEqual(["m1"]);
});

it("validates and sanitizes the new general settings fields", () => {
  expect(hiddenModelsSchema.parse([" A ", "a", "b", "a", "   "])).toEqual(["A", "a", "b"]);
  expect(hiddenModelsSchema.safeParse(Array.from({ length: 201 }, () => "m")).success).toBe(false);
  expect(hiddenModelsSchema.safeParse(["x".repeat(161)]).success).toBe(false);
  expect(promptCacheTtlSchema.parse("1h")).toBe("1h");
  expect(promptCacheTtlSchema.safeParse("10m").success).toBe(false);
  expect(providerAccountPoolStrategySchema.parse("round_robin")).toBe("round_robin");
  expect(providerAccountPoolStrategySchema.safeParse("random").success).toBe(false);
  expect(patchInstanceGeneralSettingsSchema.parse({
    hiddenModels: [" a ", "a"],
    promptCacheTtl: "5m",
    providerAccountPoolStrategy: "manual",
  })).toEqual({ hiddenModels: ["a"], promptCacheTtl: "5m", providerAccountPoolStrategy: "manual" });
  expect(patchInstanceGeneralSettingsSchema.safeParse({ promptCacheTtl: "2d" }).success).toBe(false);
});

it("persists and projects hiddenModels, promptCacheTtl, and providerAccountPoolStrategy", async () => {
  const svc = instanceSettingsService(db);
  const { general } = await svc.updateGeneral(patchInstanceGeneralSettingsSchema.parse({
    hiddenModels: [" secret-model ", "secret-model", "other"],
    promptCacheTtl: "1h",
    providerAccountPoolStrategy: "round_robin",
  }));
  const expected = { hiddenModels: ["secret-model", "other"], promptCacheTtl: "1h", providerAccountPoolStrategy: "round_robin" };
  expect(general).toMatchObject(expected);
  expect(await svc.getGeneral()).toMatchObject(expected);
  expect((await db.select().from(instanceSettings))[0].general).toMatchObject({ hiddenModels: ["secret-model", "other"] });
  await svc.updateGeneral({ censorUsernameInLogs: true });
  expect(await svc.getGeneral()).toMatchObject(expected);
});
