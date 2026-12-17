import fs from "node:fs/promises";
import { and, asc, eq } from "drizzle-orm";
import { agents, issues, missions, projectWorkspaces } from "@paperwork/db";
import { prioritizeProjectWorkspaceCandidatesForRun } from "./heartbeat-workspace-priority.js";
import type { ResolvedWorkspaceForRun } from "./heartbeat-workspace-session.js";
import { resolveDefaultAgentWorkspaceDir } from "../home-paths.js";
import { readNonEmptyString } from "./heartbeat-run-context.js";
import { ensureManagedProjectWorkspace, REPO_ONLY_CWD_SENTINEL } from "./heartbeat-managed-workspace.js";
import { WorktreeViolation } from "./worktree/harness.js";
import type { HeartbeatRuntimeDeps, HeartbeatWorktreeCheckInput } from "./heartbeat-runtime-deps.js";

export function createHeartbeatRunWorkspaceResolver(deps: Pick<HeartbeatRuntimeDeps, "db" | "worktreeHarness">) {
  const { db, worktreeHarness } = deps;

  /**
   * worktreeCheck — call worktreeHarness.checkAction, re-throwing MUST violations.
   * SHOULD violations are logged by the harness internally; MAY violations are audit-logged.
   */
  async function worktreeCheck(opts: HeartbeatWorktreeCheckInput): Promise<void> {
    try {
      await worktreeHarness.checkAction({
        companyId: opts.agent.companyId,
        agentId: opts.agent.id,
        tool: opts.tool,
        args: opts.args,
        cwd: opts.cwd,
        filePath: opts.filePath,
        command: opts.command,
      });
    } catch (err) {
      // WorktreeViolation bubbles up as MUST violation → fail the operation
      if (err instanceof WorktreeViolation) {
        throw err;
      }
      // Unexpected error — re-throw
      throw err;
    }
  }

  async function resolveWorkspaceForRun(agent: typeof agents.$inferSelect, context: Record<string, unknown>, previousSessionParams: Record<string, unknown> | null, opts?: { useProjectWorkspace?: boolean | null }): Promise<ResolvedWorkspaceForRun> {
    const issueId = readNonEmptyString(context.issueId);
    const contextProjectId = readNonEmptyString(context.projectId);
    const contextProjectWorkspaceId = readNonEmptyString(context.projectWorkspaceId);
    const issueProjectRef = issueId
      ? await db
          .select({
            projectId: issues.projectId,
            projectWorkspaceId: issues.projectWorkspaceId,
            missionId: issues.missionId,
          })
          .from(issues)
          .where(and(eq(issues.id, issueId), eq(issues.companyId, agent.companyId)))
          .then((rows) => rows[0] ?? null)
      : null;
    const issueProjectId = issueProjectRef?.projectId ?? null;
    const preferredProjectWorkspaceId =
      issueProjectRef?.projectWorkspaceId ?? contextProjectWorkspaceId ?? null;
    // [목적] issue/context 어디에도 project가 없으면, issue가 속한 mission의 projectId로 폴백.
    //   mission에 project를 물리면 그 project의 primary workspace에서 run이 돌아간다
    //   -> source='project_primary' + workspaceId -> broadScan 허용 + durable cwd.
    //   RES-1363 류(Step Input Manifest 의 find. 광역스캔 차단)와 outputs/ 소실을 함께 방지.
    // [주의] mission.projectId가 없거나 mission 자체가 없으면 null 로 둬 기존 fallback 경로 유지.
    let resolvedProjectId = issueProjectId ?? contextProjectId;
    if (!resolvedProjectId && issueProjectRef?.missionId) {
      const [missionProjectRow] = await db
        .select({ projectId: missions.projectId })
        .from(missions)
        .where(and(eq(missions.id, issueProjectRef.missionId), eq(missions.companyId, agent.companyId)))
        .limit(1);
      resolvedProjectId = missionProjectRow?.projectId ?? null;
    }
    const useProjectWorkspace = opts?.useProjectWorkspace !== false;
    const workspaceProjectId = useProjectWorkspace ? resolvedProjectId : null;

    const unorderedProjectWorkspaceRows = workspaceProjectId
      ? await db
          .select()
          .from(projectWorkspaces)
          .where(
            and(
              eq(projectWorkspaces.companyId, agent.companyId),
              eq(projectWorkspaces.projectId, workspaceProjectId),
            ),
          )
          .orderBy(asc(projectWorkspaces.createdAt), asc(projectWorkspaces.id))
      : [];
    const projectWorkspaceRows = prioritizeProjectWorkspaceCandidatesForRun(
      unorderedProjectWorkspaceRows,
      preferredProjectWorkspaceId,
    );

    const workspaceHints = projectWorkspaceRows.map((workspace) => ({
      workspaceId: workspace.id,
      cwd: readNonEmptyString(workspace.cwd),
      repoUrl: readNonEmptyString(workspace.repoUrl),
      repoRef: readNonEmptyString(workspace.repoRef),
    }));

    if (projectWorkspaceRows.length > 0) {
      const preferredWorkspace = preferredProjectWorkspaceId
        ? projectWorkspaceRows.find((workspace) => workspace.id === preferredProjectWorkspaceId) ?? null
        : null;
      const missingProjectCwds: string[] = [];
      let hasConfiguredProjectCwd = false;
      let preferredWorkspaceWarning: string | null = null;
      if (preferredProjectWorkspaceId && !preferredWorkspace) {
        preferredWorkspaceWarning =
          `Selected project workspace "${preferredProjectWorkspaceId}" is not available on this project.`;
      }
      for (const workspace of projectWorkspaceRows) {
        let projectCwd = readNonEmptyString(workspace.cwd);
        let managedWorkspaceWarning: string | null = null;
        if (!projectCwd || projectCwd === REPO_ONLY_CWD_SENTINEL) {
          try {
            // worktree: check file-write before managed workspace operations
            await worktreeCheck({
              agent,
              tool: "file-write",
              args: { operation: "managed_workspace_setup" },
            });
            const managedWorkspace = await ensureManagedProjectWorkspace({
              companyId: agent.companyId,
              agentId: agent.id,
              projectId: workspaceProjectId ?? resolvedProjectId ?? workspace.projectId,
              repoUrl: readNonEmptyString(workspace.repoUrl),
              worktreeCheck: async (opts) =>
                worktreeCheck({ agent, tool: opts.tool, args: opts.args, cwd: opts.cwd, filePath: opts.filePath, command: opts.command }),
            });
            projectCwd = managedWorkspace.cwd;
            managedWorkspaceWarning = managedWorkspace.warning;
          } catch (error) {
            if (preferredWorkspace?.id === workspace.id) {
              preferredWorkspaceWarning = error instanceof Error ? error.message : String(error);
            }
            continue;
          }
        }
        hasConfiguredProjectCwd = true;
        const projectCwdExists = await fs
          .stat(projectCwd)
          .then((stats) => stats.isDirectory())
          .catch(() => false);
        if (projectCwdExists) {
          return {
            cwd: projectCwd,
            source: "project_primary" as const,
            projectId: resolvedProjectId,
            workspaceId: workspace.id,
            repoUrl: workspace.repoUrl,
            repoRef: workspace.repoRef,
            workspaceHints,
            warnings: [preferredWorkspaceWarning, managedWorkspaceWarning].filter(
              (value): value is string => Boolean(value),
            ),
          };
        }
        if (preferredWorkspace?.id === workspace.id) {
          preferredWorkspaceWarning =
            `Selected project workspace path "${projectCwd}" is not available yet.`;
        }
        missingProjectCwds.push(projectCwd);
      }

      const fallbackCwd = resolveDefaultAgentWorkspaceDir(agent.id);
      // worktree: check file-write before fallback workspace mkdir
      await worktreeCheck({
        agent,
        tool: "file-write",
        args: { operation: "fallback_workspace_mkdir" },
        cwd: fallbackCwd,
        filePath: fallbackCwd,
      });
      await fs.mkdir(fallbackCwd, { recursive: true });
      const warnings: string[] = [];
      if (preferredWorkspaceWarning) {
        warnings.push(preferredWorkspaceWarning);
      }
      if (missingProjectCwds.length > 0) {
        const firstMissing = missingProjectCwds[0];
        const extraMissingCount = Math.max(0, missingProjectCwds.length - 1);
        warnings.push(
          extraMissingCount > 0
            ? `Project workspace path "${firstMissing}" and ${extraMissingCount} other configured path(s) are not available yet. Using fallback workspace "${fallbackCwd}" for this run.`
            : `Project workspace path "${firstMissing}" is not available yet. Using fallback workspace "${fallbackCwd}" for this run.`,
        );
      } else if (!hasConfiguredProjectCwd) {
        warnings.push(
          `Project workspace has no local cwd configured. Using fallback workspace "${fallbackCwd}" for this run.`,
        );
      }
      return {
        cwd: fallbackCwd,
        source: "project_primary" as const,
        projectId: resolvedProjectId,
        workspaceId: projectWorkspaceRows[0]?.id ?? null,
        repoUrl: projectWorkspaceRows[0]?.repoUrl ?? null,
        repoRef: projectWorkspaceRows[0]?.repoRef ?? null,
        workspaceHints,
        warnings,
      };
    }

    if (workspaceProjectId) {
      // worktree: check file-write before managed workspace operations
      await worktreeCheck({
        agent,
        tool: "file-write",
        args: { operation: "managed_workspace_setup" },
      });
      const managedWorkspace = await ensureManagedProjectWorkspace({
        companyId: agent.companyId,
        agentId: agent.id,
        projectId: workspaceProjectId,
        repoUrl: null,
        worktreeCheck: async (opts) =>
          worktreeCheck({ agent, tool: opts.tool, args: opts.args, cwd: opts.cwd, filePath: opts.filePath, command: opts.command }),
      });
      return {
        cwd: managedWorkspace.cwd,
        source: "project_primary" as const,
        projectId: resolvedProjectId,
        workspaceId: null,
        repoUrl: null,
        repoRef: null,
        workspaceHints,
        warnings: managedWorkspace.warning ? [managedWorkspace.warning] : [],
      };
    }

    const sessionCwd = readNonEmptyString(previousSessionParams?.cwd);
    if (sessionCwd) {
      const sessionCwdExists = await fs
        .stat(sessionCwd)
        .then((stats) => stats.isDirectory())
        .catch(() => false);
      if (sessionCwdExists) {
        return {
          cwd: sessionCwd,
          source: "task_session" as const,
          projectId: resolvedProjectId,
          workspaceId: readNonEmptyString(previousSessionParams?.workspaceId),
          repoUrl: readNonEmptyString(previousSessionParams?.repoUrl),
          repoRef: readNonEmptyString(previousSessionParams?.repoRef),
          workspaceHints,
          warnings: [],
        };
      }
    }

    const cwd = resolveDefaultAgentWorkspaceDir(agent.id);
    // worktree: check file-write before default workspace mkdir
    await worktreeCheck({
      agent,
      tool: "file-write",
      args: { operation: "default_workspace_mkdir" },
      cwd,
      filePath: cwd,
    });
    await fs.mkdir(cwd, { recursive: true });
    const warnings: string[] = [];
    if (sessionCwd) {
      warnings.push(
        `Saved session workspace "${sessionCwd}" is not available. Using fallback workspace "${cwd}" for this run.`,
      );
    } else if (resolvedProjectId) {
      warnings.push(
        `No project workspace directory is currently available for this issue. Using fallback workspace "${cwd}" for this run.`,
      );
    } else {
      warnings.push(
        `No project or prior session workspace was available. Using fallback workspace "${cwd}" for this run.`,
      );
    }
    return {
      cwd,
      source: "agent_home" as const,
      projectId: resolvedProjectId,
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      workspaceHints,
      warnings,
    };
  }

  return { worktreeCheck, resolveWorkspaceForRun };
}
