// server/src/__tests__/operations-bot-manual.test.ts
//
// [파일 목적] S5-1b companion test for doc/runbooks/operations-bot.md. The manual is a
//   documentation contract for the in-house operations bot, so the test reads the manual
//   itself and checks every claim against the running server, not against a copied list:
//   (1) every method+path pair named in the manual resolves to a route registered on the
//   real app (walking the express router stack with the manual's own path patterns), so the
//   test goes red the moment a route disappears or a path drifts;
//   (2) the "Diagnosis order" section only ever tells the bot to GET;
//   (3) statuses, error codes, finding reasons and retry limits named in the manual equal
//   the exported code constants (HEARTBEAT_RUN_STATUSES, ISSUE_STATUSES, WORKFLOW_RUN_STATUSES,
//   CLAIM_HOLD_REASON_CODES, RUN_ERROR_CODE_CATEGORIES, retry budgets) or the vocabularies
//   the diagnosis route actually emits (states, recovery outcomes);
//   (4) with only an ordinary agent API key, every read route of the manual answers 200 for
//   the key's own company and is refused for another company.
// [시드 근거] real embedded PostgreSQL + the real createApp (like workflow-harness-fleet-route
//   .test.ts) so the route registry and the actor middleware are the production ones. No
//   drizzle/@paperwork/db mocks.

import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
} from "@paperwork/db";
import { HEARTBEAT_RUN_STATUSES, ISSUE_STATUSES } from "@paperwork/shared";
import { createApp as createServerApp } from "../app.js";
import { CLAIM_HOLD_REASON_CODES } from "../services/heartbeat-queue-claim.js";
import { PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS } from "../services/heartbeat-overload-backoff.js";
import { MISSING_EVIDENCE_REDISPATCH_BUDGET } from "../services/heartbeat-release-post-tx-flush.js";
import { WORK_PRODUCT_REGISTRATION_RETRY_BUDGET } from "../services/heartbeat-wp-registration-retry.js";
import { RUN_ERROR_CODE_CATEGORIES } from "../services/ops-run-diagnosis.js";
import { WORKFLOW_RUN_STATUSES } from "../services/paperwork-engine-workflow.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping operations-bot-manual tests on this host: ${support.reason ?? "unsupported environment"}`);
}

// ---------------------------------------------------------------------------
// Manual parsing
// ---------------------------------------------------------------------------

const MANUAL_PATH = fileURLToPath(new URL("../../../doc/runbooks/operations-bot.md", import.meta.url));
const ROUTE_TOKEN_RE = /\b(GET|POST|PATCH|PUT|DELETE) (\/api\/[^\s]+)/gu;

interface ManualRoute {
  method: string;
  path: string;
}

/** Distinct method+path pairs the manual names (query strings and punctuation stripped). */
function parseManualRoutes(text: string): ManualRoute[] {
  const seen = new Map<string, ManualRoute>();
  for (const match of text.matchAll(ROUTE_TOKEN_RE)) {
    const path = match[2].replace(/[.,:;)\]]+$/u, "").split("?")[0];
    if (!path.startsWith("/api/")) continue;
    const key = `${match[1]} ${path}`;
    if (!seen.has(key)) seen.set(key, { method: match[1], path });
  }
  return [...seen.values()];
}

const normalizePattern = (p: string) => p.replace(/:[A-Za-z0-9_]+/gu, ":p");
const PARAM_UUID = "11111111-2222-4333-8444-555555555555";
const concretize = (p: string) => p.replace(/:[A-Za-z0-9_]+/gu, PARAM_UUID);

/** Comma list read from a "… are a, b, c." style sentence in the manual. */
function commaListAfter(text: string, lead: RegExp): string[] {
  const match = text.match(lead);
  if (!match) throw new Error(`manual sentence not found: ${lead}`);
  return match[1].split(",").map((token) => token.trim()).filter((token) => token.length > 0);
}

// ---------------------------------------------------------------------------
// Express route registry walk (Express 5 router layers)
// ---------------------------------------------------------------------------

interface StackLayer {
  route?: { path: string; methods?: Record<string, boolean> };
  handle?: { stack?: StackLayer[] };
  path?: string | null;
  match?: (p: string) => boolean;
}

/**
 * Resolve one concrete request path against the app's router stack the way express
 * dispatches it, and return the registered route pattern (mount prefixes included)
 * or null when no route answers. Router layers are probed with `layer.match`, and
 * the child stack sees the path with the matched mount prefix removed.
 */
function findRegisteredRoute(stack: StackLayer[], prefix: string, reqPath: string, method: string): string | null {
  for (const layer of stack) {
    if (layer.route) {
      if (layer.route.methods?.[method.toLowerCase()] && layer.match?.(reqPath)) {
        return prefix + layer.route.path;
      }
      continue;
    }
    if (typeof layer.match === "function" && Array.isArray(layer.handle?.stack)) {
      if (!layer.match(reqPath)) continue;
      const mount = layer.path ?? "";
      const found = findRegisteredRoute(layer.handle!.stack!, prefix + mount, reqPath.slice(mount.length), method);
      if (found !== null) return found;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Test world
// ---------------------------------------------------------------------------

describeDb("operations-bot manual (doc/runbooks/operations-bot.md)", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let localPluginDir = "";
  let app: Awaited<ReturnType<typeof createServerApp>>;
  let manual = "";

  const token = `pk_opsbot_${randomUUID()}`;
  const own = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), issueId: randomUUID(), workflowId: randomUUID(), runId: randomUUID(), heartbeatRunId: randomUUID() };
  const other = { companyId: randomUUID(), agentId: randomUUID(), missionId: randomUUID(), issueId: randomUUID(), workflowId: randomUUID(), runId: randomUUID(), heartbeatRunId: randomUUID() };
  const responsibleUserId = `opsbot-responsible-${randomUUID().slice(0, 12)}`;
  // Diagnosis vocabulary probes: one issue + run per raw heartbeat status, plus two
  // failed runs with a linked successor for in_progress / not_recovered outcomes.
  const diag = {
    queued: randomUUID(),
    running: randomUUID(),
    succeeded: randomUUID(),
    cancelled: randomUUID(),
    timedOut: randomUUID(),
    inProgress: randomUUID(),
    notRecovered: randomUUID(),
  } as const;
  const diagIssueIds = [diag.queued, diag.running, diag.succeeded, diag.cancelled, diag.timedOut, diag.inProgress, diag.notRecovered];
  // Parent run of each probe issue (for the in_progress / not_recovered chains the
  // first run, whose successor names it through retryOfRunId).
  const diagProbeRunIds = new Map<string, string>();
  const minutesAgo = (min: number) => new Date(Date.now() - min * 60_000);

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("ops-bot-manual-");
    db = createDb(tempDb.connectionString);
    localPluginDir = await mkdtemp(path.join(tmpdir(), "ops-bot-manual-plugins-"));
    app = await createServerApp(db, {
      uiMode: "none",
      serverPort: 3100,
      storageService: {} as never,
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      allowedHostnames: [],
      bindHost: "127.0.0.1",
      authReady: true,
      companyDeletionEnabled: false,
      localPluginDir,
      resolveSession: async () => null,
    });
    manual = await readFile(MANUAL_PATH, "utf8");

    // ── own company ──
    await db.insert(companies).values({ id: own.companyId, name: "Ops Bot Own Co", issuePrefix: `OB${own.companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: own.agentId, companyId: own.companyId, name: "OpsReader", role: "engineer", status: "active", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(authUsers).values({ id: responsibleUserId, name: "Ops Bot Responsible", email: `opsbot-${responsibleUserId.slice(-6)}@example.com`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: own.companyId, principalType: "user", principalId: responsibleUserId, membershipRole: "member", status: "active" });
    await db.insert(agentApiKeys).values({
      id: randomUUID(),
      agentId: own.agentId,
      companyId: own.companyId,
      name: "operations bot key",
      keyHash: createHash("sha256").update(token).digest("hex"),
      responsibleUserId,
    });
    await db.insert(missions).values({ id: own.missionId, companyId: own.companyId, ownerAgentId: own.agentId, title: "Ops bot observed mission", description: "Manual contract mission", status: "active" });
    await db.insert(workflowDefinitions).values({ id: own.workflowId, companyId: own.companyId, missionId: own.missionId, name: "Ops bot workflow", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: own.runId, workflowId: own.workflowId, companyId: own.companyId, missionId: own.missionId, status: "running", triggeredBy: "board" });
    await db.insert(issues).values({ id: own.issueId, companyId: own.companyId, missionId: own.missionId, title: "Ops bot observed issue", status: "in_progress", originKind: "manual" });
    await db.insert(issues).values(
      diagIssueIds.map((issueId) => ({ id: issueId, companyId: own.companyId, missionId: own.missionId, title: `Diagnosis probe ${issueId.slice(0, 6)}`, status: "todo", originKind: "manual" })),
    );
    const diagRuns = [
      { id: randomUUID(), issueId: diag.queued, status: "queued", createdAt: minutesAgo(50), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.running, status: "running", createdAt: minutesAgo(49), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.succeeded, status: "succeeded", createdAt: minutesAgo(48), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.cancelled, status: "cancelled", createdAt: minutesAgo(47), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.timedOut, status: "timed_out", createdAt: minutesAgo(46), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.inProgress, status: "failed", createdAt: minutesAgo(45), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.inProgress, status: "queued", createdAt: minutesAgo(44), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.notRecovered, status: "failed", createdAt: minutesAgo(43), retryOfRunId: null as string | null },
      { id: randomUUID(), issueId: diag.notRecovered, status: "failed", createdAt: minutesAgo(42), retryOfRunId: null as string | null },
    ];
    // For the two chains the successor names the parent run id through retryOfRunId.
    const parentRunIdByIssue = new Map([
      [diag.inProgress, diagRuns[5].id],
      [diag.notRecovered, diagRuns[7].id],
    ]);
    diagRuns[6].retryOfRunId = parentRunIdByIssue.get(diag.inProgress)!;
    diagRuns[8].retryOfRunId = parentRunIdByIssue.get(diag.notRecovered)!;
    for (const run of diagRuns) {
      if (!diagProbeRunIds.has(run.issueId)) diagProbeRunIds.set(run.issueId, run.id);
    }
    await db.insert(heartbeatRuns).values(
      [
        { id: own.heartbeatRunId, companyId: own.companyId, agentId: own.agentId, issueId: own.issueId, status: "failed", errorCode: "provider_rate_limited", createdAt: minutesAgo(60) },
        ...diagRuns.map((run) => ({ companyId: own.companyId, agentId: own.agentId, invocationSource: "on_demand", ...run })),
      ],
    );

    // ── other company (the bot's key must be refused here) ──
    await db.insert(companies).values({ id: other.companyId, name: "Ops Bot Other Co", issuePrefix: `OX${other.companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: other.agentId, companyId: other.companyId, name: "OtherAgent", role: "engineer", status: "active", adapterType: "pi_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(missions).values({ id: other.missionId, companyId: other.companyId, ownerAgentId: other.agentId, title: "Other company mission", description: "Cross-company probe", status: "active" });
    await db.insert(workflowDefinitions).values({ id: other.workflowId, companyId: other.companyId, missionId: other.missionId, name: "Other company workflow", stepsJson: [] });
    await db.insert(workflowRuns).values({ id: other.runId, workflowId: other.workflowId, companyId: other.companyId, missionId: other.missionId, status: "running", triggeredBy: "board" });
    await db.insert(issues).values({ id: other.issueId, companyId: other.companyId, missionId: other.missionId, title: "Other company issue", status: "in_progress", originKind: "manual" });
    await db.insert(heartbeatRuns).values({ id: other.heartbeatRunId, companyId: other.companyId, agentId: other.agentId, issueId: other.issueId, status: "failed", createdAt: minutesAgo(30) });
  }, 120_000);

  afterAll(async () => {
    if (app) await app.runtimeShutdown.dispose();
    if (localPluginDir) await rm(localPluginDir, { recursive: true, force: true });
    if (db) await db.$client.end({ timeout: 5 }).catch(() => undefined);
    await tempDb?.cleanup();
  }, 120_000);

  const agentGet = (reqPath: string) =>
    request(app).get(reqPath).set("Authorization", `Bearer ${token}`).set("Origin", "http://localhost:3100");

  it("every method and path named in the manual is a registered route of the real app", () => {
    const routes = parseManualRoutes(manual);
    // Parse-sanity floor: the manual is route-centric; if a rewrite ever drops most
    // route mentions the check below would silently weaken, so require a real body.
    expect(routes.length).toBeGreaterThanOrEqual(12);
    const misses: string[] = [];
    const mismatches: string[] = [];
    for (const { method, path } of routes) {
      const stack = (app as unknown as { router: { stack: StackLayer[] } }).router.stack;
      const registered = findRegisteredRoute(stack, "", concretize(path), method);
      if (registered === null) {
        misses.push(`${method} ${path}`);
      } else if (normalizePattern(registered) !== normalizePattern(path)) {
        mismatches.push(`${method} ${path} resolved to registered pattern ${registered}`);
      }
    }
    expect(misses, "routes named in the manual that no registered route answers").toEqual([]);
    expect(mismatches, "manual paths whose registered pattern differs").toEqual([]);
  }, 30_000);

  it("the diagnosis order section only tells the bot to GET", () => {
    const section = manual.split(/^## /mu).find((chunk) => chunk.startsWith("Diagnosis order"));
    expect(section, "Diagnosis order section not found in the manual").toBeDefined();
    const sectionRoutes = parseManualRoutes(section!);
    expect(sectionRoutes.length).toBeGreaterThan(0);
    const writers = sectionRoutes.filter((route) => route.method !== "GET");
    expect(writers.map((route) => `${route.method} ${route.path}`)).toEqual([]);
  }, 30_000);

  it("statuses, finding reasons, error codes and retry limits in the manual equal the exported constants", () => {
    expect(commaListAfter(manual, /Heartbeat run statuses are ([a-z_, ]+)\./u)).toEqual([...HEARTBEAT_RUN_STATUSES]);
    expect(commaListAfter(manual, /Issue statuses are ([a-z_, ]+)\./u)).toEqual([...ISSUE_STATUSES]);
    expect(commaListAfter(manual, /Workflow runs use ([a-z_, ]+)\./u)).toEqual([...WORKFLOW_RUN_STATUSES]);

    const holdReasons = commaListAfter(manual, /finding queue_claim_hold \(reasons ([a-z0-9_, ]+)\)/u);
    expect([...holdReasons].sort()).toEqual([...CLAIM_HOLD_REASON_CODES].sort());

    const errorCodeMatches = [...manual.matchAll(/error_code ([a-z0-9_, or]+)/gu)];
    expect(errorCodeMatches.length).toBeGreaterThanOrEqual(1);
    const errorCodes = errorCodeMatches
      .flatMap((match) => match[1].split(/\s*,\s*|\s+or\s+/u))
      .map((code) => code.trim())
      .filter((code) => code.length > 0);
    expect(errorCodes.length).toBeGreaterThanOrEqual(3);
    for (const code of new Set(errorCodes)) {
      expect(RUN_ERROR_CODE_CATEGORIES, `manual error code ${code} is not a known run error code`).toHaveProperty(code);
    }

    const backoffMatch = manual.match(/up to (\d+) retries after the first failure/u);
    expect(backoffMatch, "provider backoff retry sentence not found").not.toBeNull();
    expect(Number(backoffMatch![1])).toBe(PROVIDER_BACKOFF_MAX_RETRY_ATTEMPTS);

    const redispatchMatch = manual.match(/redispatched at most (\d+) times/u);
    expect(redispatchMatch, "closeout redispatch sentence not found").not.toBeNull();
    expect(Number(redispatchMatch![1])).toBe(MISSING_EVIDENCE_REDISPATCH_BUDGET);

    const registrationMatch = manual.match(/registration is retried (once|twice|\d+)(?: times?)?/u);
    expect(registrationMatch, "work-product registration retry sentence not found").not.toBeNull();
    const registrationRetries = { once: 1, twice: 2 }[registrationMatch![1] as "once" | "twice"] ?? Number(registrationMatch![1]);
    expect(registrationRetries).toBe(WORK_PRODUCT_REGISTRATION_RETRY_BUDGET);
  }, 30_000);

  it("every read route of the manual answers 200 for the bot's own company with only an agent key", async () => {
    const reads: Array<[string, string]> = [
      ["self-audit", `/api/companies/${own.companyId}/ops/self-audit`],
      ["active missions", `/api/companies/${own.companyId}/missions?status=active`],
      ["runtime snapshot", `/api/missions/${own.missionId}/runtime-snapshot`],
      ["workflow run detail", `/api/workflow-runs/${own.runId}`],
      ["run diagnosis", `/api/companies/${own.companyId}/ops/runs/${own.heartbeatRunId}/diagnosis`],
      ["recovery advice", `/api/companies/${own.companyId}/missions/${own.missionId}/recovery-advice`],
      ["definition revisions", `/api/workflows/${own.workflowId}/revisions`],
      ["issue state", `/api/issues/${own.issueId}`],
    ];
    for (const [label, reqPath] of reads) {
      const res = await agentGet(reqPath);
      expect(res.status, `${label}: GET ${reqPath} -> ${JSON.stringify(res.body ?? null).slice(0, 400)}`).toBe(200);
    }
  }, 60_000);

  it("every read route of the manual is refused for another company with only an agent key", async () => {
    const refusals: Array<[string, string, number]> = [
      ["self-audit", `/api/companies/${other.companyId}/ops/self-audit`, 403],
      ["active missions", `/api/companies/${other.companyId}/missions?status=active`, 403],
      ["runtime snapshot", `/api/missions/${other.missionId}/runtime-snapshot`, 403],
      ["workflow run detail", `/api/workflow-runs/${other.runId}`, 404],
      ["run diagnosis", `/api/companies/${other.companyId}/ops/runs/${other.heartbeatRunId}/diagnosis`, 403],
      ["recovery advice", `/api/companies/${other.companyId}/missions/${other.missionId}/recovery-advice`, 403],
      ["definition revisions", `/api/workflows/${other.workflowId}/revisions`, 404],
      ["issue state", `/api/issues/${other.issueId}`, 403],
    ];
    for (const [label, reqPath, expectedStatus] of refusals) {
      const res = await agentGet(reqPath);
      expect(res.status, `${label}: GET ${reqPath} -> ${JSON.stringify(res.body ?? null).slice(0, 400)}`).toBe(expectedStatus);
    }
  }, 60_000);

  it("diagnosis states and recovery outcomes observed through the route equal the manual vocabularies", async () => {
    const states: string[] = [];
    const outcomes: string[] = [];
    for (const issueId of diagIssueIds) {
      const runId = diagProbeRunIds.get(issueId)!;
      const res = await agentGet(`/api/companies/${own.companyId}/ops/runs/${runId}/diagnosis`);
      expect(res.status, JSON.stringify(res.body ?? null).slice(0, 400)).toBe(200);
      states.push(res.body.state);
      outcomes.push(res.body.recovery.outcome);
    }
    const manualStates = commaListAfter(manual, /Diagnosis states are ([a-z_, ]+)\./u);
    expect([...new Set(states)].sort(), "observed diagnosis states vs the manual sentence").toEqual([...new Set(manualStates)].sort());

    const manualOutcomes = [...manual.matchAll(/recovery\.outcome (?:is )?(in_progress|not_recovered|none|recovered|not_needed|unknown)/gu)].map((match) => match[1]);
    expect(manualOutcomes.length).toBeGreaterThanOrEqual(2);
    for (const outcome of new Set(manualOutcomes)) {
      expect(outcomes, `manual recovery outcome ${outcome} was never observed through the route`).toContain(outcome);
    }
  }, 60_000);
});
