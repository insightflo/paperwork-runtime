import fs from "node:fs";
import { type ChildProcess } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe } from "vitest";
import { createDb, startEmbeddedPostgresTestDatabase, type EmbeddedPostgresTestDatabase, approvals, agents, agentRuntimeState, agentWikiEntries, companySkills, companySecrets, activityLog, agentWakeupRequests, companies, heartbeatRunEvents, heartbeatRunFinalizationSteps, heartbeatRunFinalizations, heartbeatRuns, instanceSettings, issueApprovals, issues, issueComments, missionSessions, missions, operatorDecisions, workflowDefinitions, workflowRuns, workflowStepRuns } from "@paperclipai/db";
import { runningProcesses } from "../adapters/index.ts";
import { waitForHeartbeatExecutionsToDrain } from "../services/heartbeat-execution-tracker.js";
import { registerHeartbeatProcessRecoveryCasesA } from "./helpers/heartbeat-process-recovery-cases-a.js";
import { registerHeartbeatProcessRecoveryCasesB } from "./helpers/heartbeat-process-recovery-cases-b.js";
import { bindHeartbeatProcessRecoveryDb } from "./helpers/heartbeat-process-recovery-fixtures.js";

describe("heartbeat orphaned process recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let database: EmbeddedPostgresTestDatabase | null = null;
  const childProcesses = new Set<ChildProcess>();
  const tempDirs = new Set<string>();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-recovery-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterEach(async () => {
    await waitForHeartbeatExecutionsToDrain(db, 5_000);
    // fire-and-forget wiki hooks(recordFailure)가 비동기 — cleanup delete 전에 settle해서
    // company/agent 삭제 후 늦은 insert가 도착해 agent_wiki_entries FK error가 나는 race를 방지.
    await new Promise((resolve) => setTimeout(resolve, 50));
    runningProcesses.clear();
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.clear();
    await db.delete(instanceSettings);
    await db.delete(issueComments);
    await db.delete(activityLog);
    await db.delete(workflowStepRuns);
    await db.delete(issueApprovals); await db.delete(operatorDecisions); await db.delete(approvals);
    await db.delete(issues);
    await db.delete(workflowRuns);
    await db.delete(workflowDefinitions);
    await db.delete(missionSessions);
    await db.delete(missions);
    await db.delete(companySecrets);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRunFinalizationSteps);
    await db.delete(heartbeatRunFinalizations);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agentWikiEntries);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (db) await waitForHeartbeatExecutionsToDrain(db, 5_000);
    for (const child of childProcesses) {
      child.kill("SIGKILL");
    }
    childProcesses.clear();
    runningProcesses.clear();
    await database?.cleanup();
  });


  bindHeartbeatProcessRecoveryDb(() => db, tempDirs);

  registerHeartbeatProcessRecoveryCasesA({
    getDb: () => db,
    tempDirs,
    childProcesses,
  });

  registerHeartbeatProcessRecoveryCasesB({
    getDb: () => db,
    childProcesses,
  });
});
