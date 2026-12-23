// [PROVIDER-OUTAGE-FAILOVER S2b] isRunWaitingOnBlockedPrimary 의 읽기 전용 계약:
//   - substitution 가능한 blocked-primary 를 "대기 아님"으로 보고하되, 컨텍스트 persist 를 하지 않는다.
//   - 프로브 확인 중 획득한 리스를 스스로 반납한다(다른 run 이 즉시 프로브할 수 있게).
//   - blocked(폴백 없음/전체 차단/프로브 대기)일 때만 true 를 반환한다.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, heartbeatRuns, issues, type Db } from "@paperwork/db";
import { isRunWaitingOnBlockedPrimary, resolveBlockedPrimaryClaim } from "../services/heartbeat-blocked-primary.js";
import { globalUsageLimitGate } from "../services/usage-limit-gate.js";
import { terminalDatabase } from "./helpers/terminal-cleanup-fixture.js";

let db!: Db;
let opened!: Awaited<ReturnType<typeof terminalDatabase>>;

beforeAll(async () => {
  opened = await terminalDatabase();
  db = opened.db;
}, 60_000);
afterAll(async () => {
  await opened?.close();
});

const PRIMARY_KEY = { adapterType: "claude_local", provider: "anthropic", model: "claude-primary-model" };
const withFallbackConfig = {
  command: "claude", provider: "anthropic", model: "claude-primary-model",
  fallback: { order: [{ provider: "zhipu", model: "glm-5.3-flash" }] },
};
const noFallbackConfig = { command: "claude", provider: "anthropic", model: "claude-primary-model" };

async function seedRun(adapterConfig: Record<string, unknown>) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  const issueId = randomUUID();
  const runId = randomUUID();
  await db.insert(companies).values({
    id: companyId, name: "Inspect co", issuePrefix: `IN${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId, companyId, name: "Inspect runner", role: "engineer", status: "active",
    adapterType: "claude_local", adapterConfig, runtimeConfig: {}, permissions: {},
  });
  await db.insert(issues).values({
    id: issueId, companyId, identifier: `IN-${companyId.slice(0, 8)}`, title: "Inspect issue", status: "todo", assigneeAgentId: agentId,
  });
  await db.insert(heartbeatRuns).values({
    id: runId, companyId, agentId, issueId, invocationSource: "assignment", triggerDetail: "system", status: "queued",
    contextSnapshot: { taskKey: `issue:${issueId}`, issueId }, createdAt: new Date(), updatedAt: new Date(),
  });
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
  const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
  return { agent, run };
}

describe("isRunWaitingOnBlockedPrimary (inspect mode)", () => {
  beforeEach(() => globalUsageLimitGate.clear());

  it("reports a substitutable blocked primary as not waiting without persisting the stamp", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "quota_exhausted" });
    const { agent, run } = await seedRun(withFallbackConfig);

    expect(await isRunWaitingOnBlockedPrimary({ db, run, agent })).toBe(false);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect((after?.contextSnapshot as Record<string, unknown>).providerBlockSubstitution).toBeUndefined();
    expect(after?.updatedAt?.getTime()).toBe(run.updatedAt.getTime()); // stale 시계 보존
  });

  it("releases the probe it inspected so the next run can be admitted immediately", async () => {
    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    const { agent, run } = await seedRun(withFallbackConfig);

    expect(await isRunWaitingOnBlockedPrimary({ db, run, agent })).toBe(false);
    // inspect 가 리스를 물고 있지 않다: 다른 run 이 곧바로 프로브에 입장할 수 있다.
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "other-run")).toBe("admitted");
    globalUsageLimitGate.releaseProviderProbeForRun("other-run");
  });

  it("returns true when no healthy fallback exists and while a foreign probe is live", async () => {
    const { agent, run } = await seedRun(noFallbackConfig);
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement" });
    expect(await isRunWaitingOnBlockedPrimary({ db, run, agent })).toBe(true);
    globalUsageLimitGate.clear();

    const twentyMinAgo = Date.now() - 20 * 60_000;
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "entitlement", nowMs: twentyMinAgo, resetsAtMs: twentyMinAgo + 60_000 });
    expect(globalUsageLimitGate.claimProviderProbe(PRIMARY_KEY, "prober-run")).toBe("admitted");
    expect(await isRunWaitingOnBlockedPrimary({ db, run, agent })).toBe(true);
    globalUsageLimitGate.releaseProviderProbeForRun("prober-run");
    expect(await isRunWaitingOnBlockedPrimary({ db, run, agent })).toBe(false);
  });

  it("the claim path stamps the substitution exactly once and keeps the row queued otherwise untouched", async () => {
    globalUsageLimitGate.recordProviderUnavailable(PRIMARY_KEY, { reason: "quota_exhausted" });
    const { agent, run } = await seedRun(withFallbackConfig);

    const first = await resolveBlockedPrimaryClaim({ db, run, agent });
    expect(first.kind).toBe("proceed");
    expect((first.kind === "proceed" ? first.run.contextSnapshot : null) as Record<string, unknown>).toMatchObject({
      providerBlockSubstitution: run.id, fallbackModel: "glm-5.3-flash", fallbackAttempt: 1,
    });
    const stamped = (first.kind === "proceed" ? first.run : run);
    const second = await resolveBlockedPrimaryClaim({ db, run: stamped, agent });
    expect(second.kind).toBe("proceed");
    if (second.kind === "proceed") {
      expect((second.run.updatedAt as Date)?.getTime()).toBe((stamped.updatedAt as Date)?.getTime()); // 재클레임은 재기록하지 않는다
    }
    const [row] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(row?.status).toBe("queued");
  });
});
