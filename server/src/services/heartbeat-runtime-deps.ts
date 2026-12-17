import type { Db, agents } from "@paperwork/db";
import type { MissionSessionAuthorityDecision } from "./heartbeat-session-state.js";
import type { MissionSessionRow } from "./sessions/mission-session-store.js";

export type HeartbeatAgentRow = typeof agents.$inferSelect;
export type HeartbeatSecretsService = ReturnType<typeof import("./secrets.js").secretService>;
export type HeartbeatWorktreeHarness = ReturnType<typeof import("./worktree/harness.js").createWorktreeHarness>;

export type HeartbeatWorktreeCheckInput = {
  agent: { id: string; companyId: string };
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  filePath?: string;
  command?: string;
};

export type HeartbeatMissionSessionBinding = {
  session: MissionSessionRow;
  sessionId: string | null;
};

export type ResolveMissionSessionAuthorityFn = (input: {
  agent: HeartbeatAgentRow;
  missionId: string | null;
  adapterType: string;
  taskSessionDisplayId?: string | null;
  taskSessionLegacySessionId?: string | null;
  runtimeSessionId?: string | null;
  resetTaskSession?: boolean;
}) => Promise<{
  decision: MissionSessionAuthorityDecision;
  missionSessionBinding: HeartbeatMissionSessionBinding | null;
}>;

export interface HeartbeatRuntimeDeps {
  db: Db;
  secretsSvc: HeartbeatSecretsService;
  worktreeHarness: HeartbeatWorktreeHarness;
}

export interface HeartbeatSessionDeps {
  db: Db;
  resolveMissionSessionAuthority: ResolveMissionSessionAuthorityFn;
}
