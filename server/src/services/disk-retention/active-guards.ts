import fs from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { extractRows } from "../heartbeat-run-output-retention-shared.js";

export interface ProtectedSessionSet {
  exactPaths: Set<string>;
  exactIds: Set<string>;
  sessionIds: string[];
  activeAgentIds: string[];
}

export interface ProtectedRunLogSet {
  runIds: Set<string>;
  logRefs: Set<string>;
}

export interface ActiveWorkCloneGuards {
  activeWorkspaceIds: Set<string>;
  activeCwds: Set<string>;
  activeIssueIds: Set<string>;
}

export interface TerminalExpiredMissionRecord {
  id: string;
  companyId: string;
  projectId: string | null;
  registeredPaths: Map<string, { isPrimary: boolean; type: string }>;
}

function addId(target: Set<string>, value: unknown) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed.length > 0) target.add(trimmed);
}

function addPathOrId(exactPaths: Set<string>, exactIds: Set<string>, value: unknown) {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed) return;
  if (path.isAbsolute(trimmed) || trimmed.includes("/") || trimmed.includes("\\")) {
    exactPaths.add(path.resolve(trimmed));
    exactIds.add(path.basename(trimmed));
  } else {
    exactIds.add(trimmed);
  }
}

export async function loadProtectedSessionSet(db: Db): Promise<ProtectedSessionSet> {
  const exactPaths = new Set<string>();
  const exactIds = new Set<string>();
  const activeAgentIdSet = new Set<string>();

  const activeRuns = extractRows(await db.execute(sql`
    SELECT agent_id, session_id_before, session_id_after,
           context_snapshot->>'sessionId' AS ctx_sid,
           context_snapshot->>'session_id' AS ctx_sid_snake
    FROM heartbeat_runs
    WHERE status IN ('queued', 'running')
       OR (finalization_version > 0 AND settled_at IS NULL)
  `));
  for (const row of activeRuns) {
    addId(activeAgentIdSet, row.agent_id);
    addPathOrId(exactPaths, exactIds, row.session_id_before);
    addPathOrId(exactPaths, exactIds, row.session_id_after);
    addPathOrId(exactPaths, exactIds, row.ctx_sid);
    addPathOrId(exactPaths, exactIds, row.ctx_sid_snake);
  }

  const runtimeStates = extractRows(await db.execute(sql`
    SELECT session_id, state_json->>'sessionId' AS json_sid, state_json->>'session_id' AS json_sid_snake
    FROM agent_runtime_state
    WHERE session_id IS NOT NULL OR state_json ? 'sessionId' OR state_json ? 'session_id'
  `));
  for (const row of runtimeStates) {
    addPathOrId(exactPaths, exactIds, row.session_id);
    addPathOrId(exactPaths, exactIds, row.json_sid);
    addPathOrId(exactPaths, exactIds, row.json_sid_snake);
  }

  const taskSessions = extractRows(await db.execute(sql`
    SELECT session_display_id,
           session_params_json->>'sessionId' AS p_sid,
           session_params_json->>'session_id' AS p_sid_snake,
           session_params_json->>'sessionFile' AS p_file,
           session_params_json->>'sessionPath' AS p_path
    FROM agent_task_sessions
  `));
  for (const row of taskSessions) {
    addPathOrId(exactPaths, exactIds, row.session_display_id);
    addPathOrId(exactPaths, exactIds, row.p_sid);
    addPathOrId(exactPaths, exactIds, row.p_sid_snake);
    addPathOrId(exactPaths, exactIds, row.p_file);
    addPathOrId(exactPaths, exactIds, row.p_path);
  }

  const missionSessionRows = extractRows(await db.execute(sql`
    SELECT DISTINCT h.session_id_before, h.session_id_after, ms.agent_id
    FROM mission_sessions ms
    JOIN missions m ON m.id = ms.mission_id
    LEFT JOIN heartbeat_runs h
      ON h.agent_id = ms.agent_id
     AND h.company_id = ms.company_id
     AND h.created_at >= ms.created_at
    WHERE ms.status = 'active'
      AND (ms.expires_at IS NULL OR ms.expires_at > now())
      AND m.status NOT IN ('completed', 'cancelled')
  `));
  for (const row of missionSessionRows) {
    addId(activeAgentIdSet, row.agent_id);
    addPathOrId(exactPaths, exactIds, row.session_id_before);
    addPathOrId(exactPaths, exactIds, row.session_id_after);
  }

  return {
    exactPaths,
    exactIds,
    sessionIds: [...exactIds].filter((id) => id.length >= 8),
    activeAgentIds: [...activeAgentIdSet].filter((id) => id.length >= 8),
  };
}

export function isSessionFileProtected(
  fullPath: string,
  realPath: string,
  protectedSet: ProtectedSessionSet,
): boolean {
  if (protectedSet.exactPaths.has(path.resolve(fullPath)) || protectedSet.exactPaths.has(path.resolve(realPath))) {
    return true;
  }
  const base = path.basename(fullPath);
  const stem = base.replace(/\.jsonl$/i, "");
  if (protectedSet.exactIds.has(base) || protectedSet.exactIds.has(stem)) {
    return true;
  }
  if (protectedSet.sessionIds.some((id) => base.includes(id))) {
    return true;
  }
  return protectedSet.activeAgentIds.some((agentId) => base.includes(agentId));
}

export async function loadProtectedRunLogSet(db: Db): Promise<ProtectedRunLogSet> {
  const runIds = new Set<string>();
  const logRefs = new Set<string>();
  const rows = extractRows(await db.execute(sql`
    SELECT id, log_ref
    FROM heartbeat_runs
    WHERE status IN ('queued', 'running')
       OR (finalization_version > 0 AND settled_at IS NULL)
  `));
  for (const row of rows) {
    addId(runIds, row.id);
    if (typeof row.log_ref === "string" && row.log_ref.trim()) {
      logRefs.add(row.log_ref.trim().replace(/\\/g, "/"));
    }
  }
  return { runIds, logRefs };
}

export function isRunLogFileProtected(
  relativePath: string,
  fileName: string,
  protectedSet: ProtectedRunLogSet,
): boolean {
  const normRel = relativePath.replace(/\\/g, "/");
  if (protectedSet.logRefs.has(normRel)) return true;
  const stem = fileName.replace(/\.(ndjson|ndjson\.gz)$/i, "");
  return protectedSet.runIds.has(stem);
}

export async function loadActiveWorkCloneGuards(db: Db): Promise<ActiveWorkCloneGuards> {
  const activeWorkspaceIds = new Set<string>();
  const activeCwds = new Set<string>();
  const activeIssueIds = new Set<string>();

  const runs = extractRows(await db.execute(sql`
    SELECT issue_id,
           context_snapshot->>'executionWorkspaceId' AS exec_ws_id,
           context_snapshot->>'workspaceId' AS ws_id
    FROM heartbeat_runs
    WHERE status IN ('queued', 'running')
       OR (finalization_version > 0 AND settled_at IS NULL)
  `));
  for (const row of runs) {
    addId(activeIssueIds, row.issue_id);
    addId(activeWorkspaceIds, row.exec_ws_id);
    addId(activeWorkspaceIds, row.ws_id);
  }

  const services = extractRows(await db.execute(sql`
    SELECT execution_workspace_id, cwd
    FROM workspace_runtime_services
    WHERE status IN ('starting', 'running')
  `));
  for (const row of services) {
    addId(activeWorkspaceIds, row.execution_workspace_id);
    if (typeof row.cwd === "string" && row.cwd.trim()) {
      const resolvedCwd = path.resolve(row.cwd.trim());
      activeCwds.add(resolvedCwd);
      const realCwd = await fs.realpath(resolvedCwd).catch(() => null);
      if (realCwd) activeCwds.add(realCwd);
    }
  }

  return { activeWorkspaceIds, activeCwds, activeIssueIds };
}

export async function loadTerminalExpiredMissions(
  db: Db,
  cutoff: Date,
): Promise<TerminalExpiredMissionRecord[]> {
  const missionRows = extractRows(await db.execute(sql`
    SELECT m.id, m.company_id, m.project_id
    FROM missions m
    WHERE m.status IN ('completed', 'cancelled')
      AND COALESCE(m.completed_at, m.updated_at) < ${cutoff.toISOString()}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM workflow_runs wr
        WHERE wr.mission_id = m.id
          AND wr.status NOT IN ('completed', 'failed', 'cancelled')
      )
      AND NOT EXISTS (
        SELECT 1 FROM heartbeat_runs h
        LEFT JOIN issues i ON i.id = h.issue_id
        WHERE (i.mission_id = m.id OR h.context_snapshot->>'missionId' = m.id::text)
          AND (h.status IN ('queued', 'running') OR (h.finalization_version > 0 AND h.settled_at IS NULL))
      )
  `));

  if (missionRows.length === 0) return [];
  const missionIds = missionRows.map((row) => String(row.id));
  const productRows = extractRows(await db.execute(sql`
    SELECT i.mission_id, wp.is_primary, wp.type,
           wp.metadata->>'path' AS meta_path,
           wp.metadata->>'artifactPath' AS meta_artifact_path,
           wp.metadata->>'filePath' AS meta_file_path
    FROM issue_work_products wp
    JOIN issues i ON i.id = wp.issue_id
    WHERE i.mission_id = ANY(ARRAY[${sql.join(missionIds.map((id) => sql`${id}`), sql`, `)}]::uuid[])
  `));

  const productsByMission = new Map<string, Map<string, { isPrimary: boolean; type: string }>>();
  for (const row of productRows) {
    const missionId = String(row.mission_id ?? "");
    if (!missionId) continue;
    let map = productsByMission.get(missionId);
    if (!map) {
      map = new Map();
      productsByMission.set(missionId, map);
    }
    for (const rawPath of [row.meta_path, row.meta_artifact_path, row.meta_file_path]) {
      if (typeof rawPath === "string" && rawPath.trim()) {
        const meta = { isPrimary: row.is_primary === true, type: String(row.type ?? "") };
        const resolved = path.resolve(rawPath.trim());
        map.set(resolved, meta);
        const real = await fs.realpath(resolved).catch(() => null);
        if (real) map.set(real, meta);
      }
    }
  }

  return missionRows.map((row) => ({
    id: String(row.id),
    companyId: String(row.company_id),
    projectId: typeof row.project_id === "string" ? row.project_id : null,
    registeredPaths: productsByMission.get(String(row.id)) ?? new Map(),
  }));
}
