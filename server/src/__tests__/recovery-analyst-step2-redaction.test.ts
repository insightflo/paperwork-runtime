import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  missions,
  workflowDefinitions,
  workflowRuns,
  workflowStepRuns,
  type Db,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { collectRecoveryAnalystInput } from "../services/recovery/recovery-analyst-collect.js";
import { buildRecoveryAnalystPrompt } from "../services/recovery/recovery-analyst-run.js";

let db: Db;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("recovery-analyst-redaction-", { freshMigrations: true });
  db = createDb(temp.connectionString);
}, 180_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

const openAiKey = ["sk-", "abcdefghijklmnopqrstuvwxyz"].join("");
const awsKey = ["AKIA", "0123456789ABCDEF"].join("");
const githubToken = ["ghp_", "abcdefghijklmnopqrstuvwxyz"].join("");
const githubPat = ["github_pat_", "11ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("");
const slackToken = ["xoxb-", "123456789012-123456789012-abcdefghijklmnopqrstuvwx"].join("");
const bearerSecret = "abcdefghijklmnop";
const basicSecret = "dXNlcjpwYXNz";
const jwtToken = ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c"].join(".");
const urlPassword = "supersecretpass";
const pemBody = "MIIEpAIBAAKCAQEA70123456789abcdef";
const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const pemFooter = ["-----END ", "PRIVATE KEY-----"].join("");
const pemBlock = [pemHeader, pemBody, pemFooter].join("\n");
const opaqueAuthorization = "opaque-authorization-token";
const cookieSecret = "session-secret-value";
const xApiKeySecret = "x-api-key-secret-value";
const passwordSecret = "correct-horse-battery-staple";
const tokenSecret = "token-assignment-secret";

const secretAtoms = [
  openAiKey,
  awsKey,
  githubToken,
  githubPat,
  slackToken,
  bearerSecret,
  basicSecret,
  jwtToken,
  urlPassword,
  pemBody,
  opaqueAuthorization,
  cookieSecret,
  xApiKeySecret,
  passwordSecret,
  tokenSecret,
];

describe("recovery analyst credential redaction", () => {
  it("never exposes heartbeat or comment credentials in collected evidence or the LLM prompt", async () => {
    const [company] = await db.insert(companies).values({
      name: `Recovery redaction ${randomUUID()}`,
      issuePrefix: `RR${randomUUID().replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "owner", status: "idle" }).returning();
    const [mission] = await db.insert(missions).values({
      companyId: company.id,
      ownerAgentId: agent.id,
      title: "Redaction mission",
      status: "active",
    }).returning();
    const [workflow] = await db.insert(workflowDefinitions).values({
      companyId: company.id,
      missionId: mission.id,
      name: "Redaction workflow",
      stepsJson: [{ id: "publish", type: "tool" }],
    }).returning();
    const [run] = await db.insert(workflowRuns).values({
      workflowId: workflow.id,
      companyId: company.id,
      missionId: mission.id,
      status: "failed",
      triggeredBy: "test",
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId: company.id,
      missionId: mission.id,
      title: "Redaction artifact",
      status: "blocked",
    }).returning();
    const [stepRun] = await db.insert(workflowStepRuns).values({
      workflowRunId: run.id,
      stepId: "publish",
      issueId: issue.id,
      status: "failed",
      lastDispatchErrorSummary: "redaction failure",
    }).returning();
    await db.insert(heartbeatRuns).values({
      companyId: company.id,
      agentId: agent.id,
      issueId: issue.id,
      workflowStepRunId: stepRun.id,
      invocationSource: "assignment",
      status: "failed",
      errorCode: "credential-fixture",
      error: `heartbeat failure ${githubToken} ${slackToken} Basic ${basicSecret} ${jwtToken}`,
      stdoutExcerpt: `stdout ${openAiKey} Bearer ${bearerSecret}\n${pemBlock}`,
      stderrExcerpt: `stderr ${githubPat} https://deploy-user:${urlPassword}@example.com/path`,
      contextSnapshot: {
        authorization: `Authorization: ${opaqueAuthorization}`,
        cookie: `Cookie: session=${cookieSecret}`,
        apiKeyHeader: `X-API-Key: ${xApiKeySecret}`,
        awsKey,
        nested: { password: `password = ${passwordSecret}` },
      },
      resultJson: { output: `result token=${tokenSecret}` },
    });
    await db.insert(issueComments).values({
      companyId: company.id,
      issueId: issue.id,
      authorUserId: "operator",
      body: [
        "operator note marker",
        `github ${githubToken}`,
        `pat ${githubPat}`,
        `slack ${slackToken}`,
        `basic Basic ${basicSecret}`,
        `jwt ${jwtToken}`,
        `url https://deploy-user:${urlPassword}@example.com/path`,
        pemBlock,
        `openai ${openAiKey}`,
        `aws ${awsKey}`,
        `bearer Bearer ${bearerSecret}`,
        `Authorization: ${opaqueAuthorization}`,
        `Cookie: session=${cookieSecret}`,
        `X-API-Key: ${xApiKeySecret}`,
        `password = ${passwordSecret}`,
        `token=${tokenSecret}`,
      ].join("\n"),
    });

    const input = await collectRecoveryAnalystInput(db, {
      companyId: company.id,
      missionId: mission.id,
      workflowRunId: run.id,
      stepRunId: stepRun.id,
    });

    expect(input).not.toBeNull();
    const heartbeatEvidence = input?.heartbeatFailures[0] as Record<string, unknown>;
    expect(Object.keys(heartbeatEvidence).sort()).toEqual([
      "error",
      "errorCode",
      "exitCode",
      "finishedAt",
      "id",
      "startedAt",
      "status",
    ]);
    const serializedEvidence = JSON.stringify(input);
    expect(serializedEvidence).toContain("operator note marker");
    expect(serializedEvidence).toContain("heartbeat failure");
    expect(serializedEvidence).toContain("REDACTED");
    const prompt = buildRecoveryAnalystPrompt(input!);
    const serializedPrompt = `${prompt.systemPrompt}\n${prompt.userContent}`;
    for (const secret of secretAtoms) {
      expect(serializedEvidence).not.toContain(secret);
      expect(serializedPrompt).not.toContain(secret);
    }
  });
});
