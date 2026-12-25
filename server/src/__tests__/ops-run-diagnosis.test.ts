// S5-1a: read-only ops run diagnosis endpoint — real embedded PostgreSQL, no drizzle mocks.
// Acceptance source: .herdr/briefs/run-diagnose.md (as amended by gate 1 round 1 + round 2 notes).
// Every assertion is on structured fields; no error/log text may ever reach the answer body.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import request from "supertest";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, operatorDecisions, type Db } from "@paperwork/db";
import { errorHandler } from "../middleware/index.js";
import { opsRunDiagnosisRoutes } from "../routes/ops-run-diagnosis.js";
import { buildOpsRunDiagnosis, type OpsRunDiagnosisInput } from "../services/ops-run-diagnosis.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

type Ctx = { companyId: string; agentId: string };

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping ops-run-diagnosis DB tests: ${support.reason ?? "unsupported"}`);

describeDb("ops run diagnosis endpoint (embedded PostgreSQL)", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const exec = (q: SQL) => db.execute(q);
  // Rework 2: ONE listening server for the whole file. The per-request express app
  // + ephemeral supertest server was exposed to cross-process misdelivery under
  // extreme load; the actor is selected per request through a mutable holder and
  // tests in this file run sequentially.
  let server: Server | null = null;
  let currentActor: Record<string, unknown> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("ops-run-diagnosis-");
    db = createDb(tempDb.connectionString);
    const app = express();
    app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
      (req as unknown as { actor: unknown }).actor = currentActor;
      next();
    });
    app.use("/api", opsRunDiagnosisRoutes(db));
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
  }, 60_000);
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (server) server.close(() => resolve());
      else resolve();
    });
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  // ── seeding helpers ─────────────────────────────────────────────────────────
  async function seedCompany(label = "Diag Co"): Promise<Ctx> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await exec(sql`INSERT INTO companies (id, name, issue_prefix, require_board_approval_for_new_agents)
      VALUES (${companyId}, ${label}, ${randomUUID()}, false)`);
    await exec(sql`INSERT INTO agents (id, company_id, name, status)
      VALUES (${agentId}, ${companyId}, ${`Diag Agent ${label}`}, 'active')`);
    return { companyId, agentId };
  }

  async function seedIssue(
    c: Ctx,
    opts: { identifier?: string | null; missionId?: string | null } = {},
  ): Promise<string> {
    const issueId = randomUUID();
    await exec(sql`INSERT INTO issues (id, company_id, title, identifier, mission_id)
      VALUES (${issueId}, ${c.companyId}, 'Diag issue', ${opts.identifier ?? null}, ${opts.missionId ?? null})`);
    return issueId;
  }

  async function seedMission(c: Ctx): Promise<string> {
    const missionId = randomUUID();
    await exec(sql`INSERT INTO missions (id, company_id, owner_agent_id, title)
      VALUES (${missionId}, ${c.companyId}, ${c.agentId}, 'Diag mission')`);
    return missionId;
  }

  async function seedStepRun(companyId: string, generation = 2): Promise<string> {
    const definitionId = randomUUID();
    const workflowRunId = randomUUID();
    const stepRunId = randomUUID();
    await exec(sql`INSERT INTO workflow_definitions (id, company_id, name)
      VALUES (${definitionId}, ${companyId}, 'Diag workflow')`);
    await exec(sql`INSERT INTO workflow_runs (id, workflow_id, company_id, status, triggered_by)
      VALUES (${workflowRunId}, ${definitionId}, ${companyId}, 'running', 'diagnosis-test')`);
    await exec(sql`INSERT INTO workflow_step_runs (id, workflow_run_id, step_id, status, execution_generation)
      VALUES (${stepRunId}, ${workflowRunId}, 's1', 'running', ${generation})`);
    return stepRunId;
  }

  interface RunSeed {
    id?: string;
    companyId: string;
    agentId: string;
    issueId?: string | null;
    status: string;
    errorCode?: string | null;
    error?: string | null;
    createdAtMinAgo?: number;
    startedMinAgo?: number | null;
    finishedMinAgo?: number | null;
    wakeupRequestId?: string | null;
    workflowStepRunId?: string | null;
    generation?: number | null;
    usage?: Record<string, unknown> | null;
    context?: Record<string, unknown> | null;
    result?: Record<string, unknown> | null;
    retryOf?: string | null;
    stdout?: string | null;
  }

  async function insertRun(o: RunSeed): Promise<string> {
    const id = o.id ?? randomUUID();
    await exec(sql`INSERT INTO heartbeat_runs
      (id, company_id, agent_id, issue_id, status, error_code, error, started_at, finished_at, created_at,
        wakeup_request_id, workflow_step_run_id, workflow_execution_generation, usage_json,
        context_snapshot, result_json, retry_of_run_id, stdout_excerpt)
      VALUES (${id}, ${o.companyId}, ${o.agentId}, ${o.issueId ?? null}, ${o.status}, ${o.errorCode ?? null},
        ${o.error ?? null},
        ${o.startedMinAgo == null ? null : sql`now() - make_interval(mins => ${o.startedMinAgo}::int)`},
        ${o.finishedMinAgo == null ? null : sql`now() - make_interval(mins => ${o.finishedMinAgo}::int)`},
        now() - make_interval(mins => ${o.createdAtMinAgo ?? 0}::int),
        ${o.wakeupRequestId ?? null}, ${o.workflowStepRunId ?? null}, ${o.generation ?? null},
        ${o.usage == null ? null : JSON.stringify(o.usage)},
        ${o.context == null ? null : JSON.stringify(o.context)},
        ${o.result == null ? null : JSON.stringify(o.result)},
        ${o.retryOf ?? null}, ${o.stdout ?? null})`);
    return id;
  }

  async function insertWakeup(
    c: Ctx,
    opts: { reason?: string | null; generation?: number | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    await exec(sql`INSERT INTO agent_wakeup_requests
      (id, company_id, agent_id, source, reason, status, workflow_execution_generation)
      VALUES (${id}, ${c.companyId}, ${c.agentId}, 'automation', ${opts.reason ?? null}, 'queued', ${opts.generation ?? null})`);
    return id;
  }

  interface EventSeed {
    companyId: string;
    eventType: string;
    layer: string;
    workflowStepRunId?: string | null;
    heartbeatRunId?: string | null;
    issueId?: string | null;
    verdict?: string | null;
    executionGeneration?: number | null;
    reasonCode?: string | null;
    createdMinAgo?: number;
  }

  async function insertEvent(o: EventSeed): Promise<string> {
    const id = randomUUID();
    await exec(sql`INSERT INTO workflow_transition_events
      (id, company_id, workflow_step_run_id, heartbeat_run_id, issue_id, event_type, layer,
        verdict, execution_generation, reason_code, created_at)
      VALUES (${id}, ${o.companyId}, ${o.workflowStepRunId ?? null}, ${o.heartbeatRunId ?? null}, ${o.issueId ?? null},
        ${o.eventType}, ${o.layer}, ${o.verdict ?? null}, ${o.executionGeneration ?? null}, ${o.reasonCode ?? null},
        now() - make_interval(mins => ${o.createdMinAgo ?? 0}::int))`);
    return id;
  }

  const MINIMAL_DECISION_DEFINITION = {
    options: [],
    actions: [{ id: "ok", label: "OK", outcome: "submit", tone: "primary", requiresSelection: false }],
    selection: null,
    comment: { mode: "disabled", label: null, placeholder: null, maxLength: 0 },
    approvedScope: [],
    forbiddenScope: [],
  } as const;

  async function insertPendingOperatorDecision(c: Ctx, issueId: string): Promise<string> {
    const [row] = await db
      .insert(operatorDecisions)
      .values({
        companyId: c.companyId,
        requestKey: `diagnosis-${randomUUID()}`,
        requestHash: randomUUID(),
        status: "pending",
        priority: "high",
        interactionType: "action",
        title: "Waiting decision",
        description: "",
        sourceType: "issue",
        sourceId: `issue:${issueId}`,
        sourceContext: { missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [] },
        issueId,
        definition: MINIMAL_DECISION_DEFINITION,
        continuationMode: "issue_current_assignee",
      })
      .returning({ id: operatorDecisions.id });
    return row.id;
  }

  // ── request helpers ─────────────────────────────────────────────────────────
  const agentOf = (c: Ctx) => ({ type: "agent", agentId: c.agentId, companyId: c.companyId, source: "agent_jwt" });

  const diag = (actor: Record<string, unknown>, companyId: string, runId: string) => {
    currentActor = actor;
    return request(server!).get(`/api/companies/${companyId}/ops/runs/${runId}/diagnosis`);
  };
  /** Same shared server, raw (pre-encoded) path — for ids with whitespace. */
  const diagRaw = (actor: Record<string, unknown>, path: string) => {
    currentActor = actor;
    return request(server!).get(path);
  };

  const finding = (body: { findings: Array<{ code: string }> }, code: string) =>
    body.findings.find((f) => f.code === code);

  // ── acceptance 1: rate limit + succeeded fallback ───────────────────────────
  it("a provider_rate_limited run with a succeeded fallback run: failed, provider category, recovered, both ids", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c, { identifier: "DIAG-1" });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed",
      errorCode: "provider_rate_limited", error: "rate limited raw text", createdAtMinAgo: 60,
      startedMinAgo: 59, finishedMinAgo: 58,
    });
    const fallbackId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded",
      createdAtMinAgo: 57, startedMinAgo: 56, finishedMinAgo: 55, retryOf: runId,
      context: { wakeReason: "adapter_fallback" },
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("failed");
    expect(res.body.run).toMatchObject({
      id: runId, status: "failed", errorCode: "provider_rate_limited", issueId, issueIdentifier: "DIAG-1",
      agentId: c.agentId, agentName: `Diag Agent Diag Co`,
    });
    expect(res.body.recovery.outcome).toBe("recovered");
    expect(res.body.recovery.chain).toEqual([
      { id: fallbackId, status: "succeeded", errorCode: null, relation: "fallback" },
    ]);
    expect(finding(res.body, "provider_rate_limited")).toMatchObject({
      code: "provider_rate_limited", category: "provider", suggestedNextStep: "wait_for_recovery",
      evidence: [{ source: "heartbeat_run", id: runId, field: "error_code", value: "provider_rate_limited" }],
    });
    expect(res.body.limits).toContain("error_text_not_interpreted");
  });

  // ── acceptance 2: recovery outcome variants ─────────────────────────────────
  it("recovery outcomes: running fallback in_progress, failed fallback not_recovered, none, not_needed", async () => {
    const c = await seedCompany();
    const issueRunning = await seedIssue(c);
    const rootRunning = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueRunning, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueRunning, status: "running", createdAtMinAgo: 30, retryOf: rootRunning, context: { wakeReason: "adapter_fallback" } });

    const issueFailed = await seedIssue(c);
    const rootFailed = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueFailed, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueFailed, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 30, finishedMinAgo: 29, retryOf: rootFailed, context: { wakeReason: "adapter_fallback" } });

    const issueNone = await seedIssue(c);
    const rootNone = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueNone, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });

    const issueSucceeded = await seedIssue(c);
    const rootSucceeded = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: issueSucceeded, status: "succeeded", createdAtMinAgo: 60, finishedMinAgo: 58 });

    const running = await diag(agentOf(c), c.companyId, rootRunning);
    expect(running.status).toBe(200);
    expect(running.body.recovery.outcome).toBe("in_progress");

    const failed = await diag(agentOf(c), c.companyId, rootFailed);
    expect(failed.status).toBe(200);
    expect(failed.body.recovery.outcome).toBe("not_recovered");
    expect(failed.body.limits).not.toContain("recovery_chain_truncated");

    const none = await diag(agentOf(c), c.companyId, rootNone);
    expect(none.status).toBe(200);
    expect(none.body.recovery.outcome).toBe("none");

    const succeeded = await diag(agentOf(c), c.companyId, rootSucceeded);
    expect(succeeded.status).toBe(200);
    expect(succeeded.body.recovery.outcome).toBe("not_needed");
  });

  // ── acceptance 3: queued hold events ────────────────────────────────────────
  it("a queued run reports the LAST recorded hold code; without an event no reason is invented", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const withHold = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60 });
    const olderEvent = await insertEvent({ companyId: c.companyId, eventType: "queue_claim_held", layer: "queue_claim", heartbeatRunId: withHold, reasonCode: "pacing", createdMinAgo: 40 });
    const newerEvent = await insertEvent({ companyId: c.companyId, eventType: "queue_claim_held", layer: "queue_claim", heartbeatRunId: withHold, reasonCode: "retry_backoff", createdMinAgo: 10 });
    expect(olderEvent).not.toBe(newerEvent);

    const res = await diag(agentOf(c), c.companyId, withHold);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("waiting");
    expect(res.body.lastRecordedHold).toEqual({ eventId: newerEvent, reasonCode: "retry_backoff" });
    expect(finding(res.body, "queue_claim_hold")).toMatchObject({
      code: "queue_claim_hold", category: "queue_or_process", suggestedNextStep: "wait_for_recovery",
      evidence: [{ source: "workflow_transition_event", id: newerEvent, field: "reason_code", value: "retry_backoff" }],
    });

    const withoutHold = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60 });
    const bare = await diag(agentOf(c), c.companyId, withoutHold);
    expect(bare.status).toBe(200);
    expect(bare.body.state).toBe("waiting");
    expect(bare.body.lastRecordedHold).toBeNull();
    expect(finding(bare.body, "queue_claim_hold")).toBeUndefined();
  });

  // ── acceptance 4: QA request_changes verdict for this step and attempt ──────
  it("qa request_changes verdict names the run's own attempt event even after the step generation is raised", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const stepRunId = await seedStepRun(c.companyId, 2);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "turn_budget_exceeded",
      createdAtMinAgo: 60, finishedMinAgo: 58, workflowStepRunId: stepRunId, generation: 2,
    });
    const ownEvent = await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 2, createdMinAgo: 20 });
    await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 5, createdMinAgo: 25 });
    await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 9, createdMinAgo: 15 });
    await exec(sql`UPDATE workflow_step_runs SET execution_generation = 9 WHERE id = ${stepRunId}`);

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "qa_request_changes")).toMatchObject({
      code: "qa_request_changes", category: "qa", suggestedNextStep: "inspect_step_input",
      evidence: [{ source: "workflow_transition_event", id: ownEvent, field: "verdict", value: "request_changes" }],
    });
    expect(res.body.limits).not.toContain("verdict_without_attempt");
  });

  it("the attempt generation falls back to the run's wakeup row when the run row has none", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const stepRunId = await seedStepRun(c.companyId, 3);
    const wakeupId = await insertWakeup(c, { reason: "workflow_step_runnable", generation: 3 });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "turn_budget_exceeded",
      createdAtMinAgo: 60, finishedMinAgo: 58, workflowStepRunId: stepRunId, generation: null, wakeupRequestId: wakeupId,
    });
    const ownEvent = await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 3, createdMinAgo: 20 });
    await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 4, createdMinAgo: 25 });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "qa_request_changes")).toMatchObject({
      evidence: [{ source: "workflow_transition_event", id: ownEvent, field: "verdict", value: "request_changes" }],
    });
  });

  it("a verdict event without a generation is used only for its own heartbeat run", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const stepRunId = await seedStepRun(c.companyId, 2);
    const otherRunId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 90, finishedMinAgo: 89 });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "turn_budget_exceeded",
      createdAtMinAgo: 60, finishedMinAgo: 58, workflowStepRunId: stepRunId, generation: 2,
    });
    await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: null, heartbeatRunId: otherRunId, createdMinAgo: 30 });
    const ownEvent = await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: null, heartbeatRunId: runId, createdMinAgo: 20 });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "qa_request_changes")).toMatchObject({
      evidence: [{ source: "workflow_transition_event", id: ownEvent, field: "verdict", value: "request_changes" }],
    });
    expect(res.body.limits).toContain("verdict_without_attempt");
  });

  // ── acceptance 5: waiting for a person ──────────────────────────────────────
  it("a pending operator decision yields the waiting_on_operator_approval finding with ask_human", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const runId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60 });
    const decisionId = await insertPendingOperatorDecision(c, issueId);

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "waiting_on_operator_approval")).toMatchObject({
      code: "waiting_on_operator_approval", category: "human", suggestedNextStep: "ask_human",
      evidence: [{ source: "operator_decision", id: decisionId, field: "id", value: decisionId }],
    });
  });

  // ── acceptance 6 + 13: unknown error code with error text ───────────────────
  it("an error code unknown to the table stays unclassified_error_code even when error text carries a classifier token", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "token_expired",
      error: "token_expired plus raw text", createdAtMinAgo: 60, finishedMinAgo: 58,
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.run.errorCode).toBe("token_expired");
    expect(finding(res.body, "unclassified_error_code")).toMatchObject({
      code: "unclassified_error_code", category: "unknown", suggestedNextStep: "inspect_step_input",
      evidence: [{ source: "heartbeat_run", id: runId, field: "error_code", value: "token_expired" }],
    });
    expect(res.body.findings.map((f: { category: string }) => f.category)).not.toContain("auth_refreshable");
    expect(res.body.limits).toContain("error_text_not_interpreted");
  });

  it("an unprintable error code is replaced by unprintable_code everywhere in the answer", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rawCode = "bad code\nwith spaces";
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: rawCode,
      createdAtMinAgo: 60, finishedMinAgo: 58,
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.run.errorCode).toBe("unprintable_code");
    expect(finding(res.body, "unclassified_error_code")).toMatchObject({
      evidence: [{ source: "heartbeat_run", id: runId, field: "error_code", value: "unprintable_code" }],
    });
    expect(JSON.stringify(res.body)).not.toContain(rawCode);
  });

  // ── acceptance 7: access control ────────────────────────────────────────────
  it("access: same company 200, other company 403, foreign run 404, malformed ids 404 not 500", async () => {
    const own = await seedCompany("Own Co");
    const other = await seedCompany("Other Co");
    const ownIssue = await seedIssue(own);
    const ownRunId = await insertRun({ companyId: own.companyId, agentId: own.agentId, issueId: ownIssue, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    const foreignIssue = await seedIssue(other);
    const foreignRunId = await insertRun({ companyId: other.companyId, agentId: other.agentId, issueId: foreignIssue, status: "failed", createdAtMinAgo: 60, finishedMinAgo: 58 });

    const ok = await diag(agentOf(own), own.companyId, ownRunId);
    expect(ok.status).toBe(200);
    expect(ok.body.run.id).toBe(ownRunId);

    const refused = await diag(agentOf(other), own.companyId, ownRunId);
    expect(refused.status).toBe(403);

    const foreignRun = await diag(agentOf(own), own.companyId, foreignRunId);
    expect(foreignRun.status).toBe(404);
    expect(foreignRun.body).not.toHaveProperty("run");

    const malformedRun = await diag(agentOf(own), own.companyId, "not-a-uuid");
    expect(malformedRun.status).toBe(404);

    const malformedCompany = await diag(agentOf(own), "not-a-uuid", ownRunId);
    expect(malformedCompany.status).toBe(404);

    const unknownRun = await diag(agentOf(own), own.companyId, randomUUID());
    expect(unknownRun.status).toBe(404);
  });

  // ── acceptance 8: no secret material in the answer ──────────────────────────
  it("secret text seeded in error, context, result, log excerpt and comment never reaches the answer", async () => {
    const SECRET = "SECRETMARKER-9f31ab";
    const c = await seedCompany();
    const issueId = await seedIssue(c, { identifier: "DIAG-S" });
    await exec(sql`INSERT INTO issue_comments (id, company_id, issue_id, author_agent_id, body)
      VALUES (${randomUUID()}, ${c.companyId}, ${issueId}, ${c.agentId}, ${`comment mentions ${SECRET}`})`);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed",
      error: `adapter failed: ${SECRET}`, createdAtMinAgo: 60, finishedMinAgo: 58,
      context: { note: `context note ${SECRET}`, wakeReason: "adapter_fallback", fallbackModel: "fb-model" },
      result: { output: `result output ${SECRET}` },
      stdout: `log excerpt ${SECRET}`,
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "adapter_failed")).toMatchObject({ category: "provider" });
    expect(res.body.limits).toContain("adapter_failed_is_unspecific");
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  // ── acceptance 9: read-only proof ───────────────────────────────────────────
  it("row counts and updated_at values are unchanged for the named tables", async () => {
    const c = await seedCompany();
    const missionId = await seedMission(c);
    const issueId = await seedIssue(c, { identifier: "DIAG-9", missionId });
    const stepRunId = await seedStepRun(c.companyId, 2);
    const wakeupId = await insertWakeup(c, { reason: "issue_assigned", generation: 2 });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60,
      wakeupRequestId: wakeupId, workflowStepRunId: stepRunId, generation: 2,
    });
    await insertEvent({ companyId: c.companyId, eventType: "queue_claim_held", layer: "queue_claim", heartbeatRunId: runId, reasonCode: "pacing", createdMinAgo: 30 });
    await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 2, createdMinAgo: 20 });
    await insertPendingOperatorDecision(c, issueId);
    await exec(sql`INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id)
      VALUES (${randomUUID()}, ${c.companyId}, 'system', 'seed', 'seed.action', 'issue', ${issueId})`);

    const snapshot = async () => ({
      runs: await db.$client`select count(*)::int as count, coalesce(string_agg(id::text || ':' || coalesce(updated_at::text, '<null>'), ',' order by id::text), '') as stamp from heartbeat_runs`,
      issues: await db.$client`select count(*)::int as count, coalesce(string_agg(id::text || ':' || coalesce(updated_at::text, '<null>'), ',' order by id::text), '') as stamp from issues`,
      steps: await db.$client`select count(*)::int as count, coalesce(string_agg(id::text || ':' || coalesce(started_at::text, '<null>'), ',' order by id::text), '') as stamp from workflow_step_runs`,
      events: await db.$client`select count(*)::int as count, coalesce(string_agg(id::text || ':' || coalesce(created_at::text, '<null>'), ',' order by id::text), '') as stamp from workflow_transition_events`,
      wakeups: await db.$client`select count(*)::int as count, coalesce(string_agg(id::text || ':' || coalesce(updated_at::text, '<null>'), ',' order by id::text), '') as stamp from agent_wakeup_requests`,
      activity: await db.$client`select count(*)::int as count from activity_log`,
    });

    const before = await snapshot();
    for (let i = 0; i < 2; i += 1) {
      const res = await diag(agentOf(c), c.companyId, runId);
      expect(res.status).toBe(200);
    }
    const after = await snapshot();
    expect(after).toEqual(before);
  });

  // ── acceptance 10: chain cut at 10 + row-limit truncation; acceptance 15: loop ─
  it("a chain of more than 10 later runs is cut to 10 and reports recovery_chain_truncated", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rootId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    for (let i = 0; i < 12; i += 1) {
      await insertRun({
        companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 50 - i,
        finishedMinAgo: 49 - i, retryOf: rootId, context: { wakeReason: "adapter_failed_retry" },
      });
    }

    const res = await diag(agentOf(c), c.companyId, rootId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.chain).toHaveLength(10);
    expect(res.body.recovery.chain[0].relation).toBe("retry");
    expect(res.body.limits).toContain("recovery_chain_truncated");
  });

  it("reaching the successor row limit reports unknown instead of not_recovered", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rootId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 300, finishedMinAgo: 299 });
    await db.$client`insert into heartbeat_runs (id, company_id, agent_id, issue_id, status, created_at)
      select gen_random_uuid(), ${c.companyId}, ${c.agentId}, ${issueId}, 'failed', now() - make_interval(mins => (298 - g)::int)
      from generate_series(1, 201) as g`;

    const res = await diag(agentOf(c), c.companyId, rootId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("unknown");
    expect(res.body.limits).toContain("recovery_chain_truncated");
  });

  it("a reference loop made by a manual update ends the walk", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const parentId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    const childId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 50, finishedMinAgo: 49, retryOf: parentId, context: { wakeReason: "adapter_failed_retry" } });
    await exec(sql`UPDATE heartbeat_runs SET retry_of_run_id = ${childId} WHERE id = ${parentId}`);

    const res = await diag(agentOf(c), c.companyId, parentId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.chain).toEqual([
      { id: childId, status: "failed", errorCode: null, relation: "retry" },
    ]);
  });

  // ── acceptance 11: multi-hop recovery ───────────────────────────────────────
  it("A to B failed to D succeeded is recovered for A with the full descendant chain", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const aId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    const bId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 50, finishedMinAgo: 49, retryOf: aId, context: { wakeReason: "adapter_failed_retry" } });
    const dId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded", createdAtMinAgo: 40, startedMinAgo: 39, finishedMinAgo: 38, retryOf: bId, context: { wakeReason: "adapter_fallback" } });

    const res = await diag(agentOf(c), c.companyId, aId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("recovered");
    expect(res.body.recovery.chain).toEqual([
      { id: bId, status: "failed", errorCode: "adapter_failed", relation: "retry" },
      { id: dId, status: "succeeded", errorCode: null, relation: "fallback" },
    ]);
  });

  // ── acceptance 12: pause-resume child running ───────────────────────────────
  it("a running agent_pause_resume child gives in_progress with relation pause_resume", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rootId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited", createdAtMinAgo: 60, finishedMinAgo: 58 });
    const childId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "running", createdAtMinAgo: 30, retryOf: rootId, context: { wakeReason: "agent_pause_resume" } });

    const res = await diag(agentOf(c), c.companyId, rootId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("in_progress");
    expect(res.body.recovery.chain).toEqual([
      { id: childId, status: "running", errorCode: null, relation: "pause_resume" },
    ]);
  });

  // ── acceptance 14: run without issue ────────────────────────────────────────
  it("a run without an issue gives recovery outcome unknown with the run_without_issue limit", async () => {
    const c = await seedCompany();
    const runId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: null, status: "failed", createdAtMinAgo: 60, finishedMinAgo: 58 });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("unknown");
    expect(res.body.limits).toContain("run_without_issue");
    expect(res.body.recovery.chain).toEqual([]);
  });

  // ── binding note: provider-403 ladder anchor visibility ─────────────────────
  it("the ladder anchor sees the context-named retry; a non-anchor run gets anchored_recovery_not_visible", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const anchorId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 60, finishedMinAgo: 58 });
    const nonAnchorId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 50, finishedMinAgo: 49 });
    const ladderId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded", createdAtMinAgo: 40,
      startedMinAgo: 39, finishedMinAgo: 38,
      context: { wakeReason: "provider_403_retry", retryOfRunId: anchorId },
    });

    const anchorRes = await diag(agentOf(c), c.companyId, anchorId);
    expect(anchorRes.status).toBe(200);
    expect(anchorRes.body.recovery.outcome).toBe("recovered");
    expect(anchorRes.body.recovery.chain).toEqual([
      { id: ladderId, status: "succeeded", errorCode: null, relation: "other" },
    ]);

    const nonAnchorRes = await diag(agentOf(c), c.companyId, nonAnchorId);
    expect(nonAnchorRes.status).toBe(200);
    expect(nonAnchorRes.body.recovery.outcome).toBe("none");
    expect(nonAnchorRes.body.limits).toContain("anchored_recovery_not_visible");
  });

  // ── binding notes: summary fields, timed_out, model "unknown", missing code ─
  it("run summary carries structured fields; timed_out maps to failed; model unknown is null; missing code is reported", async () => {
    const c = await seedCompany();
    const missionId = await seedMission(c);
    const issueId = await seedIssue(c, { identifier: "DIAG-77", missionId });
    const stepRunId = await seedStepRun(c.companyId, 2);
    const wakeupId = await insertWakeup(c, { reason: "issue_assigned", generation: 7 });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "timed_out", errorCode: "execution_stale_timeout",
      createdAtMinAgo: 60, startedMinAgo: 59, finishedMinAgo: 58,
      wakeupRequestId: wakeupId, workflowStepRunId: stepRunId, generation: null,
      usage: { model: "primary-model" }, context: { fallbackModel: "fb-model" },
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe("failed");
    expect(res.body.run).toMatchObject({
      id: runId, agentId: c.agentId, agentName: "Diag Agent Diag Co", issueId, issueIdentifier: "DIAG-77",
      missionId, workflowStepRunId: stepRunId, status: "timed_out", errorCode: "execution_stale_timeout",
      wakeReason: "issue_assigned", model: "primary-model", fallbackModel: "fb-model",
    });
    expect(Number.isNaN(Date.parse(res.body.run.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(res.body.run.startedAt))).toBe(false);
    expect(Number.isNaN(Date.parse(res.body.run.finishedAt))).toBe(false);
    expect(finding(res.body, "execution_stale_timeout")).toMatchObject({ category: "queue_or_process" });

    const unknownModelIssue = await seedIssue(c);
    const unknownModelRun = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId: unknownModelIssue, status: "failed",
      createdAtMinAgo: 30, finishedMinAgo: 29, usage: { model: "unknown" },
    });
    const unknownModelRes = await diag(agentOf(c), c.companyId, unknownModelRun);
    expect(unknownModelRes.status).toBe(200);
    expect(unknownModelRes.body.run.model).toBeNull();
    expect(finding(unknownModelRes.body, "error_code_missing")).toMatchObject({
      code: "error_code_missing", category: "unknown", suggestedNextStep: "inspect_step_input",
    });
  });

  // ── rework 1 of 2, finding 1: no free text through "structured" columns ──
  it("unlisted wake reason, non-conforming issue identifier and person-like model values are never echoed", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c, { identifier: "ALICE@EXAMPLE.COM" });
    const wakeupId = await insertWakeup(c, { reason: "SECRETMARKER-wake-reason" });
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60,
      wakeupRequestId: wakeupId,
      usage: { model: "Alice Smith" }, context: { fallbackModel: "alice@example.com" },
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.run.wakeReason).toBe("unlisted");
    expect(res.body.run.issueIdentifier).toBeNull();
    expect(res.body.run.model).toBeNull();
    expect(res.body.run.fallbackModel).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain("SECRETMARKER");
    expect(JSON.stringify(res.body)).not.toContain("ALICE@EXAMPLE.COM");
    expect(JSON.stringify(res.body)).not.toContain("alice@example.com");
  });

  it("a hold reason code outside CLAIM_HOLD_REASON_CODES is reported as unlisted and never echoed", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const runId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "queued", createdAtMinAgo: 60 });
    const eventId = await insertEvent({ companyId: c.companyId, eventType: "queue_claim_held", layer: "queue_claim", heartbeatRunId: runId, reasonCode: "AliceSmith", createdMinAgo: 30 });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.lastRecordedHold).toEqual({ eventId, reasonCode: "unlisted" });
    const holdFinding = finding(res.body, "queue_claim_hold");
    expect(holdFinding.evidence[0].value).toBe("unlisted");
    expect(JSON.stringify(res.body)).not.toContain("AliceSmith");
  });

  // ── rework 1 of 2, finding 6: model ids with slash / bracket variants ──────
  it("model ids containing a slash or bracketed variant are returned; e-mail addresses are not", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited",
      createdAtMinAgo: 60, finishedMinAgo: 58,
      usage: { model: "anthropic/claude-sonnet-4" }, context: { fallbackModel: "openai/gpt-4o[1m]" },
    });

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(res.body.run.model).toBe("anthropic/claude-sonnet-4");
    expect(res.body.run.fallbackModel).toBe("openai/gpt-4o[1m]");

    const emailRun = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 30, finishedMinAgo: 29,
      usage: { model: "model@example.com" }, context: { fallbackModel: "Bob Example" },
    });
    const emailRes = await diag(agentOf(c), c.companyId, emailRun);
    expect(emailRes.status).toBe(200);
    expect(emailRes.body.run.model).toBeNull();
    expect(emailRes.body.run.fallbackModel).toBeNull();
    expect(JSON.stringify(emailRes.body)).not.toContain("model@example.com");
  });

  // ── rework 1 of 2, finding 2: later runs of the same workflow step run ─────
  it("a succeeded later run of the same workflow step run gives recovered with relation later_run_of_step", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const stepRunId = await seedStepRun(c.companyId, 1);
    const failedId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited",
      createdAtMinAgo: 60, finishedMinAgo: 58, workflowStepRunId: stepRunId, generation: 1,
    });
    const laterId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded",
      createdAtMinAgo: 30, startedMinAgo: 29, finishedMinAgo: 28, workflowStepRunId: stepRunId, generation: 2,
    });

    const res = await diag(agentOf(c), c.companyId, failedId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("recovered");
    expect(res.body.recovery.chain).toEqual([
      { id: laterId, status: "succeeded", errorCode: null, relation: "later_run_of_step" },
    ]);
    expect(res.body.limits).not.toContain("unlinked_later_runs");
  });

  it("a later run of the issue that is neither linked nor of the same step run keeps outcome none with the unlinked_later_runs limit", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rootId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited",
      createdAtMinAgo: 60, finishedMinAgo: 58,
    });
    await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded",
      createdAtMinAgo: 30, startedMinAgo: 29, finishedMinAgo: 28,
    });

    const res = await diag(agentOf(c), c.companyId, rootId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("none");
    expect(res.body.recovery.chain).toEqual([]);
    expect(res.body.limits).toContain("unlinked_later_runs");
  });

  // ── rework 1 of 2, finding 3: generation-scoped verdict query ──────────────
  it("the qa verdict of the run's own attempt is found even when newer verdicts of other attempts exceed the row cap", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const stepRunId = await seedStepRun(c.companyId, 2);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "turn_budget_exceeded",
      createdAtMinAgo: 60, finishedMinAgo: 58, workflowStepRunId: stepRunId, generation: 2,
    });
    const ownEvent = await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 2, createdMinAgo: 50 });
    for (let i = 0; i < 25; i += 1) {
      await insertEvent({ companyId: c.companyId, eventType: "workflow_validation_verdict", layer: "workflow_validation", workflowStepRunId: stepRunId, issueId, verdict: "request_changes", executionGeneration: 3, createdMinAgo: 49 - i });
    }

    const res = await diag(agentOf(c), c.companyId, runId);
    expect(res.status).toBe(200);
    expect(finding(res.body, "qa_request_changes")).toMatchObject({
      code: "qa_request_changes", category: "qa", suggestedNextStep: "inspect_step_input",
      evidence: [{ source: "workflow_transition_event", id: ownEvent, field: "verdict", value: "request_changes" }],
    });
    expect(res.body.limits).not.toContain("verdict_without_attempt");
  });

  // ── rework 1 of 2, finding 4: limits independent of the outcome ────────────
  it("a succeeded run still reports recovery_chain_truncated and run_without_issue when they apply", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const rootId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded", createdAtMinAgo: 60, startedMinAgo: 59, finishedMinAgo: 58 });
    for (let i = 0; i < 12; i += 1) {
      await insertRun({
        companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 50 - i,
        finishedMinAgo: 49 - i, retryOf: rootId, context: { wakeReason: "adapter_failed_retry" },
      });
    }

    const res = await diag(agentOf(c), c.companyId, rootId);
    expect(res.status).toBe(200);
    expect(res.body.recovery.outcome).toBe("not_needed");
    expect(res.body.recovery.chain).toHaveLength(10);
    expect(res.body.limits).toContain("recovery_chain_truncated");

    const noIssueRun = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId: null, status: "succeeded", createdAtMinAgo: 30, startedMinAgo: 29, finishedMinAgo: 28 });
    const noIssueRes = await diag(agentOf(c), c.companyId, noIssueRun);
    expect(noIssueRes.status).toBe(200);
    expect(noIssueRes.body.recovery.outcome).toBe("not_needed");
    expect(noIssueRes.body.limits).toContain("run_without_issue");
  });

  // ── rework 1 of 2, finding 5: ladder retry predating the diagnosed run ─────
  it("anchored_recovery_not_visible is reported even when the ladder retry predates the diagnosed run", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const anchorId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 90, finishedMinAgo: 88 });
    const ladderId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "succeeded", createdAtMinAgo: 80,
      startedMinAgo: 79, finishedMinAgo: 78, context: { wakeReason: "provider_403_retry", retryOfRunId: anchorId },
    });
    const nonAnchorId = await insertRun({ companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "adapter_failed", createdAtMinAgo: 40, finishedMinAgo: 38 });

    const anchorRes = await diag(agentOf(c), c.companyId, anchorId);
    expect(anchorRes.status).toBe(200);
    expect(anchorRes.body.recovery.outcome).toBe("recovered");
    expect(anchorRes.body.recovery.chain).toEqual([
      { id: ladderId, status: "succeeded", errorCode: null, relation: "other" },
    ]);
    expect(anchorRes.body.limits).not.toContain("anchored_recovery_not_visible");

    const nonAnchorRes = await diag(agentOf(c), c.companyId, nonAnchorId);
    expect(nonAnchorRes.status).toBe(200);
    expect(nonAnchorRes.body.recovery.outcome).toBe("none");
    expect(nonAnchorRes.body.limits).toContain("anchored_recovery_not_visible");
  });

  // ── rework 2 of 2, item 1: previously-missing server-written reasons echo ──
  it("server-written wake reasons missing from the old list are echoed through the endpoint", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const statusChangedWakeup = await insertWakeup(c, { reason: "issue_status_changed" });
    const statusChangedRun = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited",
      createdAtMinAgo: 60, finishedMinAgo: 58, wakeupRequestId: statusChangedWakeup,
    });
    const scheduledWakeupId = await insertWakeup(c, { reason: "scheduled_wakeup" });
    const scheduledRun = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", createdAtMinAgo: 30,
      finishedMinAgo: 29, wakeupRequestId: scheduledWakeupId,
    });

    const statusChangedRes = await diag(agentOf(c), c.companyId, statusChangedRun);
    expect(statusChangedRes.status).toBe(200);
    expect(statusChangedRes.body.run.wakeReason).toBe("issue_status_changed");

    const scheduledRes = await diag(agentOf(c), c.companyId, scheduledRun);
    expect(scheduledRes.status).toBe(200);
    expect(scheduledRes.body.run.wakeReason).toBe("scheduled_wakeup");
  });

  // ── rework 2 of 2, item 2: padded ids give 404, never reach PostgreSQL ─────
  it("a whitespace-padded run id or company id answers 404, not 400 or 500", async () => {
    const c = await seedCompany();
    const issueId = await seedIssue(c);
    const runId = await insertRun({
      companyId: c.companyId, agentId: c.agentId, issueId, status: "failed", errorCode: "provider_rate_limited",
      createdAtMinAgo: 60, finishedMinAgo: 58,
    });

    const paddedRun = await diagRaw(agentOf(c),
      `/api/companies/${c.companyId}/ops/runs/${encodeURIComponent(` ${runId} `)}/diagnosis`);
    expect(paddedRun.status).toBe(404);

    const paddedCompany = await diagRaw(agentOf(c),
      `/api/companies/${encodeURIComponent(` ${c.companyId} `)}/ops/runs/${runId}/diagnosis`);
    expect(paddedCompany.status).toBe(404);

    const unpadded = await diag(agentOf(c), c.companyId, runId);
    expect(unpadded.status).toBe(200);
  });
});

// ── rework 2 of 2, item 1: the wake-reason fixed vocabulary (pure function) ───
// Every value the server itself writes into agent_wakeup_requests.reason or
// context_snapshot.wakeReason (literals and constants; the reason → file:line
// table lives in .herdr/verify/coder-rundiag-report.md). Values that only the
// wake API / plugins supply, and template-built skip reasons (agent.<status>),
// stay `unlisted` by design.
const SERVER_WRITTEN_WAKE_REASONS: readonly string[] = [
  // relation-carrying retry / fallback / pause reasons
  "adapter_failed_retry", "adapter_fallback", "process_lost_retry",
  "agent_pause_resume", "provider_403_retry",
  // queue / issue admission wakes
  "issue_assigned", "issue_checked_out", "issue_status_changed",
  "issue_execution_deferred", "issue_execution_promoted",
  "issue_execution_issue_not_found", "issue_execution_same_name",
  "operations_mission_issue_deferred_to_main_executor",
  "workflow_step_runnable", "heartbeat_timer", "enterprise_bot_inbound", "scheduled_wakeup",
  // skipped-wake bookkeeping (fixed literals on rows that never become runs)
  "mission.terminal", "budget.blocked",
  "heartbeat.disabled", "heartbeat.wakeOnDemand.disabled",
  // comment / approval / telegram wakes
  "issue_comment_mentioned", "issue_commented", "issue_reopened_via_comment",
  "approval_approved", "telegram_ops_chat_message", "collab_thread_message",
  // operator decision / mission owner wakes
  "operator_decision_resolved", "operator_decision_resolved_assignee_wakeup",
  "mission_owner_planning_issue_created", "mission_owner_plan_rework_requested",
  "mission_owner_plan_submission_missing", "mission_validation_request_changes",
  "plan_qa_evidence_resubmission", "owner_decision_replan_mission",
  "mission_owner_periodic_review", "mission_oversight_failure",
  "mission_oversight_liveness_ghost", "mission_owner_decision_dispatch_stalled",
  "mission_stale_source_issue_wakeup", "mission_terminal_run_closeout",
  "mission_workproduct_reuse_wakeup", "mission_unblock_action_created",
  "mission_unblock_action_stalled", "owner_action_unblock_handback_report",
  "qa_rework_cap_oversight_created", "tool_step_failure_recovery_created",
  "post_cancel_owner_turn_before_backstop", "pre_backstop_owner_turn_before_backstop",
  // redispatch / retry / recovery wakes
  "missing_evidence_redispatch", "retry_failed_run", "retry_stale_busy_runtime",
  "work_product_registration_retry", "fanout_child_failed",
  // legacy production values whose direct writers were removed from the server
  "mission_owner_retry_source_issue", "mission_owner_decision_retry_source_issue",
  // exception huddle wakes
  "exception_huddle_convened", "exception_huddle_timeout_chair_decision_required",
];

const pureWakeInput = (wakeReason: string | null, contextWakeReason: string | null = null): OpsRunDiagnosisInput => ({
  run: {
    id: "1f1f1f1f-1f1f-4f1f-8f1f-1f1f1f1f1f1f", companyId: "2f2f2f2f-2f2f-4f2f-8f2f-2f2f2f2f2f2f",
    agentId: "3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f", issueId: null, workflowStepRunId: null,
    workflowExecutionGeneration: null, wakeupRequestId: "wake-1", status: "failed",
    errorCode: null, hasErrorText: null, createdAt: new Date("2025-01-01T00:00:00.000Z"),
    startedAt: null, finishedAt: null, model: null, fallbackModel: null, contextWakeReason,
  },
  agentName: null, issue: null,
  wakeup: { reason: wakeReason, workflowExecutionGeneration: null },
  successors: [], successorsTruncated: false, ladderRetries: [], lastHold: null,
  ownVerdictEventId: null, hasUnattributedVerdict: false,
  operatorApprovalWait: { waiting: false, operatorDecisionIds: [], approvalIds: [] },
});

describe("ops run diagnosis wake-reason vocabulary (pure function)", () => {
  it.each(SERVER_WRITTEN_WAKE_REASONS)("echoes the server-written wake reason %s", (reason) => {
    expect(buildOpsRunDiagnosis(pureWakeInput(reason)).run.wakeReason).toBe(reason);
  });

  it("echoes the context snapshot wake reason when the wakeup row carries none", () => {
    expect(buildOpsRunDiagnosis(pureWakeInput(null, "issue_status_changed")).run.wakeReason).toBe("issue_status_changed");
  });

  it("wake-API, plugin and template-built wake reasons stay unlisted", () => {
    for (const reason of ["operator_resume_validation", "some_plugin_supplied_reason", "agent.paused"]) {
      expect(buildOpsRunDiagnosis(pureWakeInput(reason)).run.wakeReason).toBe("unlisted");
    }
  });
});
