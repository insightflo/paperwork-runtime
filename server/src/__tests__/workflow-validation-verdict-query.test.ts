import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PgSelectBase } from "drizzle-orm/pg-core";
import { createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { loadLatestValidationVerdicts } from "../services/workflow/dag-validation-verdicts.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEP = support.supported ? describe : describe.skip;

let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  tempDb = await startEmbeddedPostgresTestDatabase("workflow-validation-verdict-query-");
  db = createDb(tempDb.connectionString);
}, 60_000);

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await tempDb?.cleanup();
});

describeEP("loadLatestValidationVerdicts query shape", () => {
  it("pushes exact current step-run bindings into the validation verdict lookup", async () => {
    const firstIssueId = randomUUID();
    const secondIssueId = randomUUID();
    const firstStepRunId = randomUUID();
    const secondStepRunId = randomUUID();
    const bindings = new Map([
      [firstIssueId, { companyId: randomUUID(), workflowRunId: randomUUID(), workflowStepRunId: firstStepRunId }],
      [secondIssueId, { companyId: randomUUID(), workflowRunId: randomUUID(), workflowStepRunId: secondStepRunId }],
    ]);
    const orderBySpy = vi.spyOn(PgSelectBase.prototype, "orderBy");

    await loadLatestValidationVerdicts(db, bindings);

    const queries = orderBySpy.mock.contexts
      .map((query) => (query as unknown as { toSQL(): { sql: string; params: unknown[] } }).toSQL())
      .filter((query) => query.sql.includes('from "workflow_transition_events"'));
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('"workflow_transition_events"."workflow_step_run_id" in');
    expect(queries[0].params).toEqual(expect.arrayContaining([firstStepRunId, secondStepRunId]));
  });
});
