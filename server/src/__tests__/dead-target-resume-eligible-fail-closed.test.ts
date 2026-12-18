import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { issues, operatorDecisions, type Db } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport } from "./helpers/embedded-postgres.js";
import {
  seedResumeApplyScenario,
  startExecutionDefinitionFixture,
  type ExecutionDefinitionFixture,
  type RawSql,
} from "./helpers/workflow-resume-apply-fixture.js";
import { resolveDeadTargetCardContext } from "../services/missions/dead-target-card-context.js";
import { ensureDeadTargetHumanEscalation } from "../services/missions/mission-owner-dead-target-loop.js";

vi.mock("../services/workflow/resume/reviewed-policy.js", async () => {
  const helper = await import("./helpers/workflow-resume-apply-fixture.js");
  return { REVIEWED_RESUME_POLICIES: helper.TEST_REVIEWED_POLICIES };
});
vi.mock("../services/live-events.js", () => ({ publishLiveEvent: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`skip dead-target resume gate contract: ${support.reason ?? "unsupported"}`);

const SIGNING_KEY_ENV_KEYS = [
  "PAPERWORK_WORKFLOW_RESUME_SIGNING_KEY",
  "PAPERCLIP_WORKFLOW_RESUME_SIGNING_KEY",
] as const;
const VALID_SIGNING_KEY = "a".repeat(64);
const FAILURE_SIGNAL = "fetch-data HTTP 503 Service Unavailable after 3 retries";

function setValidSigningKey(): void {
  for (const key of SIGNING_KEY_ENV_KEYS) process.env[key] = VALID_SIGNING_KEY;
}

function clearSigningKey(): void {
  for (const key of SIGNING_KEY_ENV_KEYS) delete process.env[key];
}

type EscalationWorld = {
  scenario: Awaited<ReturnType<typeof seedResumeApplyScenario>>;
  oversight: typeof issues.$inferSelect;
};

function deadTargetContextInput(world: EscalationWorld) {
  return {
    companyId: world.scenario.companyId,
    missionId: world.scenario.missionId,
    loopKey: "retry_source_issue",
    ownerActionIssueId: world.oversight.id,
    anchorId: world.oversight.id,
    sourceIssueId: null,
    workflowRunId: world.scenario.runId,
    reason: FAILURE_SIGNAL,
    evidence: FAILURE_SIGNAL,
  };
}

function optionIds(options: ReadonlyArray<{ id: string }>): string[] {
  return options.map((option) => option.id);
}

describeEP("dead-target resumeEligible fail-closed producer contract", () => {
  let fixture: ExecutionDefinitionFixture | undefined;
  let db: Db;
  let sql: RawSql;
  let originalSigningEnv: Array<readonly [string, string | undefined]> = [];

  beforeAll(async () => {
    const started = await startExecutionDefinitionFixture("dead-target-resume-gate-");
    if (!started.supported) throw new Error(started.reason);
    fixture = started;
    db = started.db;
    sql = started.sql;
    originalSigningEnv = SIGNING_KEY_ENV_KEYS.map((key) => [key, process.env[key]] as const);
    setValidSigningKey();
  }, 60_000);

  afterAll(async () => {
    for (const [key, value] of originalSigningEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (fixture?.supported) await fixture.cleanup();
  });

  async function seedEscalationWorld(prefix: string): Promise<EscalationWorld> {
    const scenario = await seedResumeApplyScenario(db, sql, prefix, { missionStatus: "active" });
    const [oversight] = await db.insert(issues).values({
      companyId: scenario.companyId,
      missionId: scenario.missionId,
      assigneeAgentId: scenario.agentId,
      originKind: "mission_main_executor_oversight",
      title: `[OVERSIGHT] ${prefix}`,
      status: "blocked",
    }).returning();
    if (!oversight) throw new Error("oversight fixture insert failed");
    return { scenario, oversight };
  }

  async function ensureEscalationCard(world: EscalationWorld) {
    const input = deadTargetContextInput(world);
    return ensureDeadTargetHumanEscalation(db, {
      companyId: input.companyId,
      missionId: input.missionId,
      ownerAgentId: world.scenario.agentId,
      loopKey: input.loopKey,
      anchors: [{
        id: world.oversight.id,
        status: world.oversight.status,
        title: world.oversight.title,
        identifier: world.oversight.identifier,
      }],
      ownerActionIssueId: input.ownerActionIssueId,
      sourceIssueId: input.sourceIssueId,
      workflowRunId: input.workflowRunId,
      reason: input.reason,
      evidence: input.evidence,
    });
  }

  async function loadOnlyCard(companyId: string) {
    const [card] = await db.select().from(operatorDecisions)
      .where(eq(operatorDecisions.companyId, companyId)).limit(1);
    expect(card).toBeTruthy();
    return card!;
  }

  it("keeps and recommends resume-this-run when the verified failed run is preview-eligible", async () => {
    const world = await seedEscalationWorld("eligible-");
    const context = await resolveDeadTargetCardContext(db, deadTargetContextInput(world));

    expect(context.workflowRunId).toBe(world.scenario.runId);
    expect(context.resumeEligible).toBe(true);
    expect(optionIds(context.structuredOptions)).toContain("resume-this-run");
    expect(context.recommendedOptionId).toBe("resume-this-run");
    expect(context.structuredOptions.find((option) => option.id === "resume-this-run")).toMatchObject({
      recommended: true,
    });

    const result = await ensureEscalationCard(world);
    expect(result).toEqual({ ensured: true, reason: "card-created" });
    const card = await loadOnlyCard(world.scenario.companyId);
    expect(optionIds(card.definition.options)).toContain("resume-this-run");
    expect(card.definition.options.filter((option) => option.recommended === true).map((option) => option.id))
      .toEqual(["resume-this-run"]);
  });

  it("omits resume-this-run fail-closed without a signer in context and in the created escalation card", async () => {
    const world = await seedEscalationWorld("missing-signer-");
    clearSigningKey();
    try {
      const context = await resolveDeadTargetCardContext(db, deadTargetContextInput(world));

      expect(context.workflowRunId).toBe(world.scenario.runId);
      expect(context.resumeEligible).toBe(false);
      expect(optionIds(context.structuredOptions)).not.toContain("resume-this-run");
      expect(context.recommendedOptionId).toBe("retry-revised-input");
      expect(context.structuredOptions.filter((option) => option.recommended === true).map((option) => option.id))
        .toEqual(["retry-revised-input"]);

      const result = await ensureEscalationCard(world);
      expect(result).toEqual({ ensured: true, reason: "card-created" });
      const card = await loadOnlyCard(world.scenario.companyId);
      expect(optionIds(card.definition.options)).not.toContain("resume-this-run");
      expect(card.definition.options.filter((option) => option.recommended === true).map((option) => option.id))
        .toEqual(["retry-revised-input"]);
    } finally {
      setValidSigningKey();
    }
  });
});
