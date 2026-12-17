import type { Router } from "express";
import type { Db } from "@paperwork/db";
import {
  type accessService,
  type heartbeatService,
  logActivity,
  type workspaceOperationService,
} from "../services/index.js";
import { redactEventPayload } from "../redaction.js";
import { redactCurrentUserValue } from "../log-redaction.js";
import { evaluateFileViewFreshness } from "../services/context-safe-file-views.js";
import {
  NOT_WAITING_ON_OPERATOR_APPROVAL,
  safeMarkerForIssue,
} from "../services/operator-approval-wait.js";
import { assertBoard, assertCompanyAccess, assertCompanyAdminAccess } from "./authz.js";

type HeartbeatRunDetailRouteDependencies = {
  db: Db;
  access: ReturnType<typeof accessService>;
  heartbeat: ReturnType<typeof heartbeatService>;
  workspaceOperations: ReturnType<typeof workspaceOperationService>;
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

export function registerHeartbeatRunDetailRoutes(router: Router, deps: HeartbeatRunDetailRouteDependencies) {
  const { db, access, heartbeat, workspaceOperations, getCurrentUserRedactionOptions } = deps;
  router.get("/heartbeat-runs/:runId", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await heartbeat.getRun(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    assertCompanyAccess(req, run.companyId);
    // [approval-waiting marker] 런의 이슈에 pending 운영자 결정/승인이 있으면 파생 필드로 노출(저장 아님).
    // 관찰 용도라 판정 실패 시 본체 조회를 깨뜨리지 않는다.
    const approvalWait = run.issueId
      ? await safeMarkerForIssue(db, run.issueId)
      : NOT_WAITING_ON_OPERATOR_APPROVAL;
    res.json(redactCurrentUserValue({ ...run, waitingOnOperatorApproval: approvalWait }, await getCurrentUserRedactionOptions()));
  });

  router.post("/heartbeat-runs/:runId/cancel", async (req, res) => {
    assertBoard(req);
    const runId = req.params.runId as string;
    const existing = await heartbeat.getRun(runId);
    if (!existing) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    await assertCompanyAdminAccess(access, req, existing.companyId);
    const run = await heartbeat.cancelRun(runId);

    if (run) {
      await logActivity(db, {
        companyId: run.companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "heartbeat.cancelled",
        entityType: "heartbeat_run",
        entityId: run.id,
        details: { agentId: run.agentId },
      });
    }

    res.json(run);
  });

  router.get("/heartbeat-runs/:runId/events", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await heartbeat.getRun(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    assertCompanyAccess(req, run.companyId);

    const afterSeq = Number(req.query.afterSeq ?? 0);
    const limit = Number(req.query.limit ?? 200);
    const eventsPromise = heartbeat.listEvents(runId, Number.isFinite(afterSeq) ? afterSeq : 0, Number.isFinite(limit) ? limit : 200);
    const [events, currentUserRedactionOptions] = await Promise.all([eventsPromise, getCurrentUserRedactionOptions()]);
    const redactedEvents = events.map((event) =>
      redactCurrentUserValue({
        ...event,
        payload: redactEventPayload(event.payload),
      }, currentUserRedactionOptions),
    );
    res.json(redactedEvents);
  });

  router.get("/heartbeat-runs/:runId/log", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await heartbeat.getRun(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    assertCompanyAccess(req, run.companyId);

    const offset = Number(req.query.offset ?? 0);
    const limitBytes = Number(req.query.limitBytes ?? 256000);
    const result = await heartbeat.readLog(runId, {
      offset: Number.isFinite(offset) ? offset : 0,
      limitBytes: Number.isFinite(limitBytes) ? limitBytes : 256000,
    });

    res.json(result);
  });

  router.get("/heartbeat-runs/:runId/workspace-operations", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await heartbeat.getRun(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    assertCompanyAccess(req, run.companyId);

    const context = asRecord(run.contextSnapshot);
    const executionWorkspaceId = asNonEmptyString(context?.executionWorkspaceId);
    const operations = await workspaceOperations.listForRun(runId, executionWorkspaceId);
    res.json(redactCurrentUserValue(operations, await getCurrentUserRedactionOptions()));
  });

  // Reads the file views recorded in the run's context snapshot (with their
  // machine-generated content fingerprints) and compares them against the
  // current files in the run's workspace. Read-only diagnostic surface: it does
  // not gate execution and never parses agent-authored prose.
  router.get("/heartbeat-runs/:runId/file-view-freshness", async (req, res) => {
    const runId = req.params.runId as string;
    const run = await heartbeat.getRun(runId);
    if (!run) {
      res.status(404).json({ error: "Heartbeat run not found" });
      return;
    }
    assertCompanyAccess(req, run.companyId);

    const context = asRecord(run.contextSnapshot);
    const workspaceCwd = asNonEmptyString(asRecord(context?.paperclipWorkspace)?.cwd);
    const freshness = workspaceCwd
      ? await evaluateFileViewFreshness({
          views: context?.paperclipFileViews,
          workspaceCwd,
        })
      : [];
    res.json({ runId, workspaceCwd, freshness });
  });

  router.get("/workspace-operations/:operationId/log", async (req, res) => {
    const operationId = req.params.operationId as string;
    const operation = await workspaceOperations.getById(operationId);
    if (!operation) {
      res.status(404).json({ error: "Workspace operation not found" });
      return;
    }
    assertCompanyAccess(req, operation.companyId);

    const offset = Number(req.query.offset ?? 0);
    const limitBytes = Number(req.query.limitBytes ?? 256000);
    const result = await workspaceOperations.readLog(operationId, {
      offset: Number.isFinite(offset) ? offset : 0,
      limitBytes: Number.isFinite(limitBytes) ? limitBytes : 256000,
    });

    res.json(result);
  });
}
