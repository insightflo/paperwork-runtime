// server/src/__tests__/provider-outage-replay-driver-failfast.test.ts
//
// [S2-4b fail-fast 비공실 증명] waitCompanyRunsSettled 가 예상 불가능한 비-일시적(non-transient)
//   실패 run 을 30s spin 대신 즉시(정산 완료) 또는 1s grace 안에 실패시키는지 실제 embedded
//   PostgreSQL 로 검증한다. 드라이버 편집 전에는 케이스 1·2 가 실패해야 한다(non-vacuity).
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb, agents, companies, heartbeatRuns, type Db } from "@paperwork/db";
import { startTempDatabase, type EmbeddedPostgresInstance } from "./helpers/heartbeat-budget-database-fixture.js";
import { waitCompanyRunsSettled } from "./helpers/provider-outage-replay-driver.js";

const executeSpy = vi.fn();
vi.mock("../adapters/index.js", () => ({
  getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: executeSpy })),
  runningProcesses: new Map(),
}));

let db!: Db;
let instance: EmbeddedPostgresInstance | null = null;
let dataDir = "";

beforeAll(async () => {
  const started = await startTempDatabase();
  db = createDb(started.connectionString);
  instance = started.instance;
  dataDir = started.dataDir;
}, 120_000);

afterAll(async () => {
  await instance?.stop();
  if (dataDir) await fs.promises.rm(dataDir, { recursive: true, force: true });
});

/** 후계도 종결 step/issue/workflow 도 없는 고립 실패 run 을 심는다(정산 근거 없음). */
async function seedIsolatedFailedRun(
  errorCode: string,
  error: string,
  settledAt: Date | null,
): Promise<{ companyId: string; runId: string }> {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const runId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: `Failfast ${errorCode}`, status: "active",
    issuePrefix: `FF${companyId.replace(/-/g, "").slice(0, 8).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: `failfast agent ${errorCode}`, role: "engineer", status: "active",
    adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
  });
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, status: "failed", errorCode, error, settledAt, processLossRetryCount: 0,
  });
  return { companyId, runId };
}

async function expectUnexpectedFailureMessage(companyId: string): Promise<string> {
  try {
    await waitCompanyRunsSettled(db, companyId);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected waitCompanyRunsSettled to reject");
}

describe("provider outage replay driver fail-fast (embedded PostgreSQL)", () => {
  it("fails fast on a settled non-transient failure with id, errorCode, and error text", async () => {
    const { companyId, runId } = await seedIsolatedFailedRun("provider_auth_failed", "401 invalid api key", new Date());
    const startedAt = performance.now();
    const message = await expectUnexpectedFailureMessage(companyId);
    expect(message).toMatch(/unexpected non-transient run failure/);
    expect(message).toContain(runId);
    expect(message).toContain("provider_auth_failed");
    expect(message).toContain("401 invalid api key");
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  }, 45_000);

  it("fails fast after the 1s grace when settledAt is null and no active run exists", async () => {
    const { companyId, runId } = await seedIsolatedFailedRun("agent_not_found", "agent missing", null);
    const startedAt = performance.now();
    const message = await expectUnexpectedFailureMessage(companyId);
    const elapsed = performance.now() - startedAt;
    expect(message).toMatch(/unexpected non-transient run failure/);
    expect(message).toContain(runId);
    expect(message).toContain("agent_not_found");
    expect(message).toContain("agent missing");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(3_500);
  }, 45_000);

  it("still settles cleanly for a stale_queued terminal failure code", async () => {
    const { companyId } = await seedIsolatedFailedRun("stale_queued", "run reaped while queued", null);
    await expect(waitCompanyRunsSettled(db, companyId)).resolves.toBeUndefined();
  }, 15_000);
});
