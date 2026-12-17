import type { Router } from "express";
import { and, desc, eq, inArray, not, or, sql } from "drizzle-orm";
import { agents as agentsTable, heartbeatRuns, type Db } from "@paperwork/db";
import type { HeartbeatRunStatus } from "@paperwork/shared";
import {
  type agentService,
  type heartbeatService,
  issueService,
} from "../services/index.js";
import { redactCurrentUserValue } from "../log-redaction.js";
import { assertCompanyAccess } from "./authz.js";
import {
  parseOptionalAgentId,
  parseRunListLimit,
  parseRunStatsDays,
  parseAttentionLimit,
  parseRunStatuses,
  parseRunCursor,
  parseDismissedRunIds,
} from "./heartbeat-run-query-parsers.js";

type HeartbeatRunListRouteDependencies = {
  db: Db;
  heartbeat: ReturnType<typeof heartbeatService>;
  svc: ReturnType<typeof agentService>;
  getCurrentUserRedactionOptions: () => Promise<{ enabled: boolean }>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function registerHeartbeatRunListRoutes(router: Router, deps: HeartbeatRunListRouteDependencies) {
  const { db, heartbeat, svc, getCurrentUserRedactionOptions } = deps;
  router.get("/companies/:companyId/heartbeat-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = parseOptionalAgentId(req.query.agentId);
    const limit = parseRunListLimit(req.query.limit);
    const runs = await heartbeat.list(companyId, agentId, limit);
    res.json(runs);
  });
  router.get("/companies/:companyId/heartbeat-runs/page", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = parseOptionalAgentId(req.query.agentId);
    const limit = parseRunListLimit(req.query.limit);
    const cursor = parseRunCursor(req.query.cursor);
    const page = await heartbeat.listSummaryPage({ companyId, agentId, limit, cursor });
    res.json(page);
  });
  router.get("/companies/:companyId/heartbeat-runs/count", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = parseOptionalAgentId(req.query.agentId);
    const statuses = parseRunStatuses(req.query.status);
    const counts = await heartbeat.count({
      companyId,
      agentId,
      statuses: statuses as HeartbeatRunStatus[] | undefined,
    });
    res.json(counts);
  });
  router.get("/companies/:companyId/heartbeat-runs/stats", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = parseOptionalAgentId(req.query.agentId);
    const days = parseRunStatsDays(req.query.days);
    const stats = await heartbeat.stats({ companyId, agentId, days });
    res.json(stats);
  });
  router.get("/companies/:companyId/heartbeat-runs/attention", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const agentId = parseOptionalAgentId(req.query.agentId);
    const limit = parseAttentionLimit(req.query.limit);
    const cursor = parseRunCursor(req.query.cursor);
    const dismissedRunIds = parseDismissedRunIds(req.query.dismissedRunIds);
    const attention = await heartbeat.attention({ companyId, agentId, limit, cursor, dismissedRunIds });
    res.json(attention);
  });
  router.get("/companies/:companyId/live-runs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const minCountParam = req.query.minCount as string | undefined;
    const minCount = minCountParam ? Math.max(0, Math.min(20, parseInt(minCountParam, 10) || 0)) : 0;
    const agentId = parseOptionalAgentId(req.query.agentId);
    const columns = {
      id: heartbeatRuns.id,
      status: heartbeatRuns.status,
      invocationSource: heartbeatRuns.invocationSource,
      triggerDetail: heartbeatRuns.triggerDetail,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
      createdAt: heartbeatRuns.createdAt,
      agentId: heartbeatRuns.agentId,
      agentName: agentsTable.name,
      adapterType: agentsTable.adapterType,
      issueId: heartbeatRuns.issueId,
    };
    const activeConditions = [
      eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.status, ["queued", "running"]),
    ];
    if (agentId) activeConditions.push(eq(heartbeatRuns.agentId, agentId));
    const liveRuns = await db
      .select(columns)
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
      .where(and(...activeConditions))
      .orderBy(desc(heartbeatRuns.createdAt));
    if (minCount > 0 && liveRuns.length < minCount) {
      const activeIds = liveRuns.map((r) => r.id);
      const recentConditions = [
        eq(heartbeatRuns.companyId, companyId),
        not(inArray(heartbeatRuns.status, ["queued", "running"])),
        ...(activeIds.length > 0 ? [not(inArray(heartbeatRuns.id, activeIds))] : []),
      ];
      if (agentId) recentConditions.push(eq(heartbeatRuns.agentId, agentId));
      const recentRuns = await db
        .select(columns)
        .from(heartbeatRuns)
        .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
        .where(and(...recentConditions))
        .orderBy(desc(heartbeatRuns.createdAt))
        .limit(minCount - liveRuns.length);
      res.json([...liveRuns, ...recentRuns]);
      return;
    }
    res.json(liveRuns);
  });
  router.get("/issues/:issueId/live-runs", async (req, res) => {
    const rawId = req.params.issueId as string;
    const issueSvc = issueService(db);
    const isIdentifier = /^[A-Z]+-\d+$/i.test(rawId);
    const issue = isIdentifier ? await issueSvc.getByIdentifier(rawId) : await issueSvc.getById(rawId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    const liveRuns = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        agentId: heartbeatRuns.agentId,
        agentName: agentsTable.name,
        adapterType: agentsTable.adapterType,
      })
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, issue.companyId),
          inArray(heartbeatRuns.status, ["queued", "running"]),
          or(eq(heartbeatRuns.issueId, issue.id), sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issue.id}`),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt));
    res.json(liveRuns);
  });
  router.get("/issues/:issueId/active-run", async (req, res) => {
    const rawId = req.params.issueId as string;
    const issueSvc = issueService(db);
    const isIdentifier = /^[A-Z]+-\d+$/i.test(rawId);
    const issue = isIdentifier ? await issueSvc.getByIdentifier(rawId) : await issueSvc.getById(rawId);
    if (!issue) {
      res.status(404).json({ error: "Issue not found" });
      return;
    }
    assertCompanyAccess(req, issue.companyId);
    let run = issue.executionRunId ? await heartbeat.getRun(issue.executionRunId) : null;
    if (run && run.status !== "queued" && run.status !== "running") {
      run = null;
    }
    if (!run && issue.assigneeAgentId && issue.status === "in_progress") {
      const candidateRun = await heartbeat.getActiveRunForAgent(issue.assigneeAgentId);
      const candidateContext = asRecord(candidateRun?.contextSnapshot);
      const candidateIssueId = candidateRun?.issueId ?? asNonEmptyString(candidateContext?.issueId);
      if (candidateRun && candidateIssueId === issue.id) {
        run = candidateRun;
      }
    }
    if (!run) {
      res.json(null);
      return;
    }
    const agent = await svc.getById(run.agentId);
    if (!agent) {
      res.json(null);
      return;
    }
    res.json({
      ...redactCurrentUserValue(run, await getCurrentUserRedactionOptions()),
      agentId: agent.id,
      agentName: agent.name,
      adapterType: agent.adapterType,
    });
  });
}
