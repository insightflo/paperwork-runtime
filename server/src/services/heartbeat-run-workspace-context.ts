import fs from "node:fs/promises";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { ensureManagedRunScratchDir } from "./disk-retention/run-scratch.js";
import type { RealizedExecutionWorkspace } from "./workspace-runtime.js";

export interface HeartbeatWorkspaceContext {
  cwd: string;
  source: RealizedExecutionWorkspace["source"];
  mode: string;
  strategy: RealizedExecutionWorkspace["strategy"];
  projectId: string | null;
  workspaceId: string | null;
  repoUrl: string | null;
  repoRef: string | null;
  branchName: string | null;
  worktreePath: string | null;
  agentHome: string;
  runScratchDir: string;
}

export type HeartbeatWorktreeCheckFn = (opts: {
  agent: { id: string; companyId: string };
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  filePath?: string;
  command?: string;
}) => Promise<void>;

export async function buildHeartbeatWorkspaceContext(input: {
  agent: { id: string; companyId: string };
  runId: string;
  executionWorkspace: RealizedExecutionWorkspace;
  executionWorkspaceMode: string;
  worktreeCheck: HeartbeatWorktreeCheckFn;
}): Promise<HeartbeatWorkspaceContext> {
  const { agent, runId, executionWorkspace, executionWorkspaceMode, worktreeCheck } = input;
  const agentHome = resolveDefaultAgentWorkspaceDir(agent.id);
  // worktree: check file-write before agent home mkdir
  await worktreeCheck({
    agent,
    tool: "file-write",
    args: { operation: "agent_home_mkdir" },
    cwd: agentHome,
    filePath: agentHome,
  });
  await fs.mkdir(agentHome, { recursive: true });

  const runScratchDir = await ensureManagedRunScratchDir({
    companyId: agent.companyId,
    runId,
  });

  return {
    cwd: executionWorkspace.cwd,
    source: executionWorkspace.source,
    mode: executionWorkspaceMode,
    strategy: executionWorkspace.strategy,
    projectId: executionWorkspace.projectId,
    workspaceId: executionWorkspace.workspaceId,
    repoUrl: executionWorkspace.repoUrl,
    repoRef: executionWorkspace.repoRef,
    branchName: executionWorkspace.branchName,
    worktreePath: executionWorkspace.worktreePath,
    agentHome,
    runScratchDir,
  };
}
