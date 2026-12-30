import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, agents, approvals, heartbeatRuns, instanceSettings, issueApprovals, issues, missions,
  operatorDecisions, toolExecutionHeartbeats, workflowRecoveryAuthorities, workflowRuns, workflowStepRuns, workflowTerminalDecisions, workflowTransitionEvents, type Db } from "@paperwork/db";
import { toolProgressPolicySchema } from "@paperwork/shared";
import { evaluateMissionOversightCadence, inDrainInterruptedLookback, type CadenceSnapshot, type CadenceVerdict } from "./mission-oversight-cadence.js";
import { loadExecutionDefinition } from "./workflow/execution-definition.js";
import { classifyStepActivation, resolveEdges } from "./workflow/control-flow/edge-condition.js";
import { buildPredFactsMap, buildStepRunMap } from "./workflow/reconciler-edge-helpers.js";
import { readWorkflowRetryMetadata } from "./workflow/retry-metadata.js";
import { readControlNodeGraceWait } from "./workflow/control-flow/gate-work-product-grace.js";
import { resolveQaStepActiveExecutionTimeoutMs, resolveStepAwareActiveExecutionTimeoutMs } from "./heartbeat-stability.js";
import { isHeartbeatFinalizationV1Enabled } from "./heartbeat-finalization/flag.js";
import { loadRevisionBoardWait } from "./missions/revision-board-wait.js";
import { DECISION_GATE_LAYER } from "./workflow/decision-gate-store.js";
import { logger } from "../middleware/logger.js";

export const OVERSIGHT_SHADOW_ACTION = "mission.oversight_cadence_shadow_v1";
const NOISE_ISSUE_KINDS = new Set(["mission_main_executor_oversight", "mission_main_executor_unblock"]);
const date = (v: unknown): Date | null => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v) : null;
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** [S1-48 rework 1] 60s clock tolerance for the awaiting-start freshness window: promotion
 * writes the queued row's createdAt (transaction-start now()) a few ms BEFORE the step's
 * startedAt (a JS clock read later in the same transaction) — over 7 days on the live server
 * the normal gap stayed below 1 s and never exceeded 1.3 s, while superseded rows of an
 * earlier attempt sat hours before the present start. An admission older than the step's
 * start minus this tolerance therefore does not belong to that start. */
export const QUEUED_AWAITING_START_CLOCK_TOLERANCE_MS = 60_000;
/** [S1-48 rework 1] The startability set of startNextQueuedRunForAgent (heartbeat-queue-claim)
 * and heartbeat-queued-stale-recovery: a paused, terminated or pending_approval agent starts
 * no queued run and its recovery lane skips it, so such an admission has no 900s bound and
 * must not hide a liveness ghost. */
const AGENT_CANNOT_START = new Set(["paused", "terminated", "pending_approval"]);

/** [S1-48 rework 5 — Option B] The finalization V1 switch anchor persisted by
 * instance-settings.ts `updateExperimental` inside the `instance_settings.experimental`
 * JSONB. It is NOT a schema key and never appears in a normalized projection, so this
 * reader selects the raw column — keep the literal in sync with the writer. */
const HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY = "heartbeatFinalizationV1EnabledAt";
const INSTANCE_SETTINGS_SINGLETON_KEY = "default";

/** [S1-48 rework 5 — Option B] Strict anchor read: `date` parses only finite ISO-ish
 * strings, so an absent or invalid anchor (pre-upgrade `true`, direct DB edit) is null —
 * exactly the value the awaiting-start proof fails closed on. Select-only, same singleton
 * row heartbeat-finalization/flag.ts reads. */
const readHeartbeatFinalizationV1EnabledAt = async (db: Pick<Db, "select">): Promise<Date | null> => {
  const row = await db.select({ experimental: instanceSettings.experimental }).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, INSTANCE_SETTINGS_SINGLETON_KEY))
    .then((rows) => rows[0] ?? null);
  return date(record(row?.experimental)[HEARTBEAT_FINALIZATION_V1_ENABLED_AT_KEY]);
};

/** [S1-48 rework 1] A queued admission (heartbeat row, or a queued/deferred wake request
 * without a row yet) is awaiting the PRESENT start of its step only when every binding fact
 * holds: heartbeat finalization V1 is enabled for this database (rework 2 — see the
 * reader); the wake request names a typed step and generation; that step is the current,
 * running one at exactly that generation and not waiting for a retry; the row's issue (if
 * any) is that step's issue and neither done nor cancelled; no human wait holds the row; the
 * agent can still start runs; and the admission was created no earlier than the step's
 * present start minus the clock tolerance. Everything else — an issue-fallback binding (wake
 * without a typed step), a superseded same-generation row, a paused agent's row — stays null
 * so the cadence rule can still ghost the step. [S1-48 rework 5 — Option B] The runtime
 * switch is recorded as data too: the writer mints heartbeatFinalizationV1EnabledAt at the
 * off→on transition, and only admissions created at or after that anchor count as
 * post-switch — an admission older than the anchor is pre-switch even when every other
 * check passes, a missing or invalid anchor (pre-upgrade `true`, direct DB edit) fails
 * closed to main's exact ghost behavior, and the anchor comparison is strict with NO clock
 * tolerance (the 60s tolerance stays bound to step.startedAt only). Step lookup, `current`
 * and `stepId` below are byte-for-byte the code of main 5ef4b97bd. */
function awaitingStartStepId(input: {
  finalizationV1Enabled: boolean; finalizationV1EnabledAt: Date | null;
  queued: boolean; wakeStepId: string | null; wakeGeneration: number | null; at: Date;
  issueId: string | null; issueDoneOrCancelled: boolean; waitingForHuman: boolean; agentCanStart: boolean;
  step: Pick<CadenceSnapshot["steps"][number], "id" | "current" | "status" | "generation" | "retryCount" | "iterationIndex" | "startedAt"> | undefined;
  stepIssueId: string | null; stepRetryWaiting: boolean;
}): string | null {
  // [S1-48 rework 2 + rework 5] With finalization V1 off a legacy rework/retry does not
  // advance executionGeneration, so the wake generation cannot separate a superseded row
  // from the present admission, and the 60s clock cannot either (a fast rework restarts
  // within the window). The proof is then disabled for the whole snapshot: the field stays
  // null for every row and the verdict is exactly main 5ef4b97bd's — a queued row never
  // hides a liveness ghost on a configuration where admissions cannot be told apart. The
  // same fail-closed applies when the flag is `true` but the switch anchor is missing or
  // invalid (pre-upgrade `true`, direct DB edit): without a timestamp no admission can be
  // proven post-switch, so the exemption must not exist at all.
  if (!input.finalizationV1Enabled || !input.finalizationV1EnabledAt) return null;
  // [S1-48 rework 5 — Option B] Switch anchor, strict: an admission created before the
  // switch timestamp predates the configuration in which the generation is advanced, so
  // its wake generation proves nothing about the present attempt — exactly the
  // slack-carrying restart of advisor-g3-1713-r2 that survived every other check. NO
  // clock tolerance is applied against the anchor (only step.startedAt keeps one below):
  // a few ms of clock skew must never move a pre-switch admission across the switch.
  if (input.at.getTime() < input.finalizationV1EnabledAt.getTime()) return null;
  if (!input.queued || input.wakeStepId === null || input.wakeGeneration === null || !input.step) return null;
  if (!input.step.current || input.step.status !== "running" || input.step.generation !== input.wakeGeneration) return null;
  // [S1-48 rework 3] The flag is a runtime switch, so "V1 on now" does not prove the
  // generation was always advanced: a restart that happened while V1 was off leaves the
  // generation behind the restart counters. Every rework (iterationIndex + 1) and every
  // retry (retryCount + 1) under V1 also advances the generation by exactly one, so
  // generation >= iterationIndex + retryCount holds on every step whose restarts all
  // carried a generation; a lower generation proves at least one restart did not, the
  // queued row can no longer be told apart from a superseded one (advisor-g3-1713), and
  // the verdict falls back to main's ghost.
  if (input.step.generation < input.step.iterationIndex + input.step.retryCount) return null;
  if (input.stepRetryWaiting || input.step.startedAt === null) return null;
  if (input.issueId !== null && input.issueId !== input.stepIssueId) return null;
  if (input.issueDoneOrCancelled || input.waitingForHuman || !input.agentCanStart) return null;
  if (input.at.getTime() < input.step.startedAt.getTime() - QUEUED_AWAITING_START_CLOCK_TOLERANCE_MS) return null;
  return input.step.id;
}

/** SELECT-only, repeatable-read snapshot; no held execution locks, no reconciliation.
 * Only typed table columns and existing machine metadata readers are inspected.
 * Missing execution heartbeat is not replaced with an agent's last-completed heartbeat.
 * Legacy heartbeat updatedAt is the existing reaper freshness signal (15m base,
 * raised by explicit step timeout/QA class); it is NEVER a progress timestamp.
 */
export async function readMissionCadenceSnapshot(db: Db, companyId: string, missionId: string,
  referenceAt = new Date()): Promise<CadenceSnapshot | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '2000ms'`);
    const [mission] = await tx.select({ id: missions.id, companyId: missions.companyId, status: missions.status, createdAt: missions.createdAt })
      .from(missions).where(and(eq(missions.companyId, companyId), eq(missions.id, missionId)));
    if (!mission || !["active", "planning"].includes(mission.status)) return null;
    const s: CadenceSnapshot = { mission, runs: [], steps: [], heartbeats: [], events: [], waits: [] };
    const runRows = await tx.select().from(workflowRuns).where(and(eq(workflowRuns.companyId, companyId), eq(workflowRuns.missionId, missionId)))
      .orderBy(asc(workflowRuns.createdAt), asc(workflowRuns.id));
    const runIds = runRows.map((r) => r.id);
    const stepRows = runIds.length ? await tx.select().from(workflowStepRuns).where(inArray(workflowStepRuns.workflowRunId, runIds)) : [];
    const issueRows = await tx.select({ id: issues.id, status: issues.status, originKind: issues.originKind,
      createdAt: issues.createdAt, startedAt: issues.startedAt, completedAt: issues.completedAt })
      .from(issues).where(and(eq(issues.companyId, companyId), eq(issues.missionId, missionId), isNull(issues.hiddenAt)));
    const workIssues = issueRows.filter((i) => !NOISE_ISSUE_KINDS.has(i.originKind));
    const workIds = workIssues.map((i) => i.id), allIds = issueRows.map((i) => i.id);
    const events = await tx.select({ id: workflowTransitionEvents.id, at: workflowTransitionEvents.createdAt,
      type: workflowTransitionEvents.eventType, layer: workflowTransitionEvents.layer,
      fromStatus: workflowTransitionEvents.fromStatus, toStatus: workflowTransitionEvents.toStatus,
      stepId: workflowTransitionEvents.workflowStepRunId, transitionVersion: sql<number | null>`${workflowTransitionEvents.payload}->>'transitionVersion'` })
      .from(workflowTransitionEvents).where(and(eq(workflowTransitionEvents.companyId, companyId),
        ne(workflowTransitionEvents.layer, DECISION_GATE_LAYER),
        or(eq(workflowTransitionEvents.missionId, missionId), ...(runIds.length ? [inArray(workflowTransitionEvents.workflowRunId, runIds)] : []))))
      .orderBy(asc(workflowTransitionEvents.createdAt), asc(workflowTransitionEvents.id));
    s.events = events.map(({ stepId: _step, transitionVersion: _version, ...event }) => event);
    const decisions = await tx.select({ id: operatorDecisions.id, issueId: operatorDecisions.issueId, status: operatorDecisions.status })
      .from(operatorDecisions).where(and(eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.status, "pending"),
        or(sql`${operatorDecisions.sourceContext}->>'missionId' = ${missionId}`,
          ...(allIds.length ? [inArray(operatorDecisions.issueId, allIds)] : []))));
    const approvalRows = workIds.length ? await tx.select({ id: approvals.id, issueId: issueApprovals.issueId,
      status: approvals.status, decidedAt: approvals.decidedAt }).from(issueApprovals).innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
      .where(and(eq(approvals.companyId, companyId), inArray(issueApprovals.issueId, workIds))) : [];
    const waitingIssueIds = new Set(decisions.map((d) => d.issueId).filter((id): id is string => id !== null));
    for (const a of approvalRows) {
      const pending = ["pending", "revision_requested"].includes(a.status);
      if (pending) waitingIssueIds.add(a.issueId);
      if (pending || a.decidedAt) s.waits.push({ id: a.id, kind: "approval", until: null, satisfiedAt: pending ? null : a.decidedAt });
    }
    for (const d of decisions) s.waits.push({ id: d.id, kind: "operator_decision", until: null, satisfiedAt: null });
    const boardWait = await loadRevisionBoardWait(tx as unknown as Db, companyId, missionId);
    if (boardWait) s.waits.push({ id: boardWait.planArtifactId, kind: "approval", until: null, satisfiedAt: null });
    const replacements = runIds.length ? await tx.select({ id: workflowRecoveryAuthorities.workflowRunId }).from(workflowRecoveryAuthorities)
      .where(and(eq(workflowRecoveryAuthorities.companyId, companyId), inArray(workflowRecoveryAuthorities.workflowRunId, runIds),
        eq(workflowRecoveryAuthorities.recoveryKind, "replacement_from_start_v1"))) : [];
    const terminalDecisions = runIds.length ? await tx.select({ runId: workflowTerminalDecisions.workflowRunId,
      version: workflowTerminalDecisions.decidedAuthorityVersion, at: workflowTerminalDecisions.createdAt }).from(workflowTerminalDecisions)
      .where(and(eq(workflowTerminalDecisions.companyId, companyId), inArray(workflowTerminalDecisions.workflowRunId, runIds))) : [];
    const latestByWorkflow = new Map(runRows.map((r) => [r.workflowId, r.id]));
    const currentRuns = new Set(runRows.filter((r) => !replacements.some((p) => p.id === r.id)
      && (["running", "pending"].includes(r.status) || latestByWorkflow.get(r.workflowId) === r.id)).map((r) => r.id));
    const timeoutByStep = new Map<string, number>();
    for (const r of runRows) {
      const current = currentRuns.has(r.id);
      const rows = stepRows.filter((step) => step.workflowRunId === r.id);
      const childWait = current && r.status === "pending" && !r.childStartMaterializedAt ? r.childStartDeadlineAt : null;
      if (childWait) s.waits.push({ id: r.id, kind: "child_start", until: childWait, satisfiedAt: null });
      s.runs.push({ id: r.id, status: r.status, version: r.dispatchAuthorityVersion, current,
        createdAt: r.createdAt, startedAt: r.startedAt,
        readySince: current && r.status === "pending" && rows.length === 0 && !childWait ? r.createdAt : null,
        completedAt: r.completedAt ? terminalDecisions.find((d) => d.runId === r.id && d.version === r.dispatchAuthorityVersion)?.at ?? r.completedAt : null });
      const definition = await loadExecutionDefinition(tx, r.id, { requireHistorical: false });
      const preds = buildPredFactsMap(definition.steps, buildStepRunMap(rows));
      for (const step of rows) {
        const def = definition.steps.find((d) => d.id === step.stepId);
        // Never use labels/names/prose to decide timeout class.
        timeoutByStep.set(step.id, resolveStepAwareActiveExecutionTimeoutMs({ baseMs: 15 * 60_000,
          contract: { stepTimeoutSeconds: def?.timeoutSeconds, isQaStep: def?.qaType === "semantic" || def?.qaType === "structural" },
          qaStepActiveExecutionTimeoutMs: resolveQaStepActiveExecutionTimeoutMs() }));
        const retry = readWorkflowRetryMetadata(step.metadata.workflowRetry);
        const grace = readControlNodeGraceWait(step.metadata);
        const waitUntil = retry?.state === "waiting" ? date(retry.nextEligibleAt) : date(grace?.nextEvaluateAt);
        const waiting = current && ((step.issueId !== null && waitingIssueIds.has(step.issueId)) || waitUntil !== null);
        if (current && waitUntil) s.waits.push({ id: step.id, kind: retry ? "retry_backoff" : "control_node_grace", until: waitUntil, satisfiedAt: null });
        const transition = events.find((e) => e.stepId === step.id && e.type === "workflow_step_status_transition"
          && Number(e.transitionVersion) === step.statusTransitionVersion && e.toStatus === step.status);
        const completedAt = transition?.at ?? step.completedAt;
        // Readiness is the actual forward dependency predicate, not pending status alone.
        const ready = current && step.status === "pending" && !waiting && def && def.triggerOn !== "escalation"
          && classifyStepActivation(def, preds).runnable;
        const dependencies = def ? resolveEdges(def).filter((edge) => !edge.isBackEdge).map((edge) => rows.find((sr) => sr.stepId === edge.stepId)) : [];
        const retryEvent = events.filter((e) => e.stepId === step.id && e.type === "workflow_step_retry_scheduled").at(-1);
        const readySince = ready ? new Date(Math.max(r.createdAt.getTime(), retryEvent?.at.getTime() ?? 0,
          ...approvalRows.filter((a) => a.issueId === step.issueId).map((a) => a.decidedAt?.getTime() ?? 0),
          ...dependencies.map((p) => events.find((e) => e.stepId === p?.id && Number(e.transitionVersion) === p?.statusTransitionVersion)?.at.getTime()
            ?? p?.completedAt?.getTime() ?? 0))) : null;
        const result = record(step.metadata.toolResult), resultAt = date(result.completedAt);
        if (resultAt && typeof result.success === "boolean" && typeof result.requestId === "string" && result.requestId === step.lastDispatchRequestId) {
          s.events.push({ id: `tool-result:${step.id}:${result.requestId}`, at: resultAt, type: "tool_result", layer: "workflow_tool",
            fromStatus: null, toStatus: result.success ? "succeeded" : "failed" });
        }
        s.steps.push({ id: step.id, status: step.status, version: step.statusTransitionVersion, generation: step.executionGeneration,
          retryCount: step.retryCount, iterationIndex: step.iterationIndex, startedAt: step.startedAt, completedAt,
          current, readySince, waiting });
      }
    }
    // Typed requests prove queue admission before a heartbeat row exists. The
    // exact machine reason code below is emitted by app.ts, not parsed prose.
    // [S1-48 rework 1] Read before the heartbeat loop (same repeatable-read transaction, no
    // semantic change) so one shared agent-status read can gate both loops below.
    // [S1-48 rework 2] One flag read inside this same repeatable-read snapshot
    // transaction, immediately before its only consumers below: with finalization V1 off
    // a legacy rework/retry never advances executionGeneration, so awaitingStartStepId is
    // null for every row and the verdict is exactly main 5ef4b97bd's.
    // [S1-48 rework 5 — Option B] The switch anchor is read in the same snapshot: the
    // flag alone cannot separate pre-switch from post-switch admissions, and a missing
    // or invalid anchor fails the proof closed (see readHeartbeatFinalizationV1EnabledAt).
    const finalizationV1Enabled = await isHeartbeatFinalizationV1Enabled(tx as unknown as Db);
    const finalizationV1EnabledAt = await readHeartbeatFinalizationV1EnabledAt(tx as unknown as Db);
    const wakes = await tx.select({ id: agentWakeupRequests.id, issueId: agentWakeupRequests.issueId, reason: agentWakeupRequests.reason,
      agentId: agentWakeupRequests.agentId, status: agentWakeupRequests.status,
      stepId: agentWakeupRequests.workflowStepRunId, generation: agentWakeupRequests.workflowExecutionGeneration,
      requestedAt: agentWakeupRequests.requestedAt }).from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.missionId, missionId), inArray(agentWakeupRequests.status, ["queued", "deferred_issue_execution"])));
    // Mission-only wakes (including the monitor's real periodic-review path) and
    // issue-less typed workflow heartbeats must not vanish at an issue-only join.
    const hbs = await tx.select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, issueId: heartbeatRuns.issueId, status: heartbeatRuns.status,
      errorCode: heartbeatRuns.errorCode,
      observedAt: heartbeatRuns.updatedAt, createdAt: heartbeatRuns.createdAt, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
      stepId: heartbeatRuns.workflowStepRunId, generation: heartbeatRuns.workflowExecutionGeneration,
      wakeStepId: agentWakeupRequests.workflowStepRunId, wakeGeneration: agentWakeupRequests.workflowExecutionGeneration,
      wakeupRequestId: heartbeatRuns.wakeupRequestId, wakeReason: agentWakeupRequests.reason })
      .from(heartbeatRuns).leftJoin(agentWakeupRequests, and(eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId), eq(agentWakeupRequests.companyId, companyId)))
      .where(and(eq(heartbeatRuns.companyId, companyId), or(
        and(isNull(heartbeatRuns.issueId), eq(agentWakeupRequests.missionId, missionId)),
        ...(allIds.length ? [inArray(heartbeatRuns.issueId, allIds)] : []),
        ...(stepRows.length ? [inArray(heartbeatRuns.workflowStepRunId, stepRows.map((sr) => sr.id))] : []))))
      .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));
    // [S1-48 rework 1] One batched agent-status read for every row and wake agent; the
    // startable set is AGENT_CANNOT_START's complement (same set startNextQueuedRunForAgent
    // refuses and heartbeat-queued-stale-recovery skips).
    const agentIds = [...new Set([...hbs.map((hb) => hb.agentId), ...wakes.map((wake) => wake.agentId)])];
    const agentRows = agentIds.length ? await tx.select({ id: agents.id, status: agents.status }).from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds))) : [];
    const agentCanStart = new Set(agentRows.filter((a) => !AGENT_CANNOT_START.has(a.status)).map((a) => a.id));
    const group = (hb: typeof hbs[number]) => hb.stepId ?? hb.issueId ?? hb.agentId;
    const latestHb = new Map(hbs.map((hb) => [group(hb), hb.id]));
    const stepDrain = new Map<string, { interrupted: boolean; finishedAt: Date | null }>();
    const observe = (id: string, at: Date) => s.events.push({ id, at, type: "owner_diagnosis", layer: "mission_owner_supervision", fromStatus: null, toStatus: null });
    for (const hb of hbs) {
      if (hb.wakeReason === "mission_owner_periodic_review" || issueRows.some((i) => i.id === hb.issueId && NOISE_ISSUE_KINDS.has(i.originKind))) {
        observe(`heartbeat-observation:${hb.id}`, hb.observedAt); continue;
      }
      const step = stepRows.find((sr) => sr.id === hb.stepId || (!hb.stepId && hb.issueId !== null && sr.issueId === hb.issueId && currentRuns.has(sr.workflowRunId)));
      const drainInterrupted = hb.status === "failed" && hb.errorCode === "shutdown_interrupted"
        && inDrainInterruptedLookback(hb.finishedAt, referenceAt);
      if (step) stepDrain.set(step.id, { interrupted: drainInterrupted, finishedAt: hb.finishedAt });
      const issue = workIssues.find((i) => i.id === hb.issueId);
      // Assignment-path heartbeats retain pre-start generation 0; only non-zero mismatches prove supersession.
      // Initial-generation assignment wakes can precede step start; resets still require creation at or after start.
      const current = (!hb.stepId || Boolean(step)) && (["queued", "running"].includes(hb.status) || latestHb.get(group(hb)) === hb.id)
        && !["done", "cancelled"].includes(issue?.status ?? "")
        && (!step || (currentRuns.has(step.workflowRunId) && (hb.generation === null || hb.generation === 0 || hb.generation === step.executionGeneration)
          && (step.startedAt === null || hb.createdAt >= step.startedAt || (step.executionGeneration === 0 && hb.generation === 0))
          && readWorkflowRetryMetadata(step.metadata.workflowRetry)?.state !== "waiting"));
      // [S1-48 rework 1] The awaiting-start proof is computed against the WAKE's typed step,
      // never the issue-fallback step above: a row whose wake names no step (or another
      // step) is not an admission for this step's start. Freshness uses the row's createdAt
      // (transaction time) against the step's startedAt (process clock) minus the tolerance.
      const wakeStep = s.steps.find((sr) => sr.id === hb.wakeStepId);
      const wakeStepRaw = stepRows.find((sr) => sr.id === hb.wakeStepId);
      const awaitingStart = awaitingStartStepId({
        finalizationV1Enabled, finalizationV1EnabledAt,
        queued: hb.status === "queued", wakeStepId: hb.wakeStepId, wakeGeneration: hb.wakeGeneration,
        at: hb.createdAt, issueId: hb.issueId, issueDoneOrCancelled: ["done", "cancelled"].includes(issue?.status ?? ""),
        waitingForHuman: hb.issueId !== null && waitingIssueIds.has(hb.issueId), agentCanStart: agentCanStart.has(hb.agentId),
        step: wakeStep, stepIssueId: wakeStepRaw?.issueId ?? null,
        stepRetryWaiting: readWorkflowRetryMetadata(wakeStepRaw?.metadata.workflowRetry)?.state === "waiting",
      });
      s.heartbeats.push({ id: hb.id, status: hb.status, current, stepId: step?.id ?? null,
        observedAt: hb.status === "queued" ? hb.createdAt : hb.observedAt, startedAt: hb.startedAt, finishedAt: hb.finishedAt,
        allowedIntervalMs: timeoutByStep.get(step?.id ?? "") ?? 15 * 60_000, waiting: hb.issueId !== null && waitingIssueIds.has(hb.issueId),
        awaitingStartStepId: awaitingStart,
        ...(drainInterrupted ? { drainInterrupted: true } : {}) });
    }
    for (const wake of wakes) {
      if (wake.reason === "mission_owner_periodic_review" || (wake.issueId !== null && !workIds.includes(wake.issueId))) {
        observe(`wake-observation:${wake.id}`, wake.requestedAt); continue;
      }
      if (hbs.some((hb) => hb.wakeupRequestId === wake.id)) continue;
      const step = s.steps.find((sr) => sr.id === wake.stepId);
      if (wake.stepId && (!step?.current || wake.generation !== step.generation)) continue;
      // [S1-48 rework 1] Row-less queued/deferred wakes follow the same awaiting-start rule,
      // with requestedAt as the admission clock and the wake's own agent as the actor.
      const wakeStepRaw = stepRows.find((sr) => sr.id === wake.stepId);
      const awaitingStart = awaitingStartStepId({
        finalizationV1Enabled, finalizationV1EnabledAt,
        queued: wake.status === "queued" || wake.status === "deferred_issue_execution",
        wakeStepId: wake.stepId, wakeGeneration: wake.generation,
        at: wake.requestedAt, issueId: wake.issueId,
        issueDoneOrCancelled: ["done", "cancelled"].includes(workIssues.find((i) => i.id === wake.issueId)?.status ?? ""),
        waitingForHuman: wake.issueId !== null && waitingIssueIds.has(wake.issueId), agentCanStart: agentCanStart.has(wake.agentId),
        step, stepIssueId: wakeStepRaw?.issueId ?? null,
        stepRetryWaiting: readWorkflowRetryMetadata(wakeStepRaw?.metadata.workflowRetry)?.state === "waiting",
      });
      s.heartbeats.push({ id: wake.id, stepId: wake.stepId, status: "queued", current: true, observedAt: wake.requestedAt,
        startedAt: null, finishedAt: null, allowedIntervalMs: 15 * 60_000, waiting: wake.issueId !== null && waitingIssueIds.has(wake.issueId),
        awaitingStartStepId: awaitingStart });
    }
    for (const issue of workIssues.filter((i) => !stepRows.some((sr) => sr.issueId === i.id))) {
      if (!["todo", "in_progress", "blocked"].includes(issue.status)) continue;
      s.steps.push({ id: issue.id, status: issue.status === "todo" ? "pending" : issue.status === "blocked" ? "blocked" : "running", version: 0, generation: 0,
        retryCount: 0, iterationIndex: 0, current: true, startedAt: issue.startedAt, completedAt: issue.completedAt,
        readySince: issue.status === "todo" ? new Date(Math.max(issue.createdAt.getTime(),
          ...approvalRows.filter((a) => a.issueId === issue.id).map((a) => a.decidedAt?.getTime() ?? 0))) : null, waiting: waitingIssueIds.has(issue.id) });
      for (const hb of s.heartbeats.filter((h) => hbs.some((raw) => raw.id === h.id && raw.issueId === issue.id))) hb.stepId = issue.id;
    }
    const tools = runIds.length ? await tx.select({ id: toolExecutionHeartbeats.id, stepId: toolExecutionHeartbeats.stepRunId,
      generation: toolExecutionHeartbeats.executionGeneration, retryCount: toolExecutionHeartbeats.retryCount, iterationIndex: toolExecutionHeartbeats.iterationIndex,
      state: toolExecutionHeartbeats.state, startedAt: toolExecutionHeartbeats.startedAt, observedAt: toolExecutionHeartbeats.lastProgressAt,
      finishedAt: toolExecutionHeartbeats.finishedAt, policy: toolExecutionHeartbeats.policy }).from(toolExecutionHeartbeats)
      .where(and(eq(toolExecutionHeartbeats.companyId, companyId), inArray(toolExecutionHeartbeats.workflowRunId, runIds))) : [];
    for (const tool of tools) {
      const step = s.steps.find((sr) => sr.id === tool.stepId);
      const policy = toolProgressPolicySchema.parse(tool.policy);
      s.heartbeats.push({ id: tool.id, stepId: tool.stepId, status: tool.state === "active" ? "running" : tool.state,
        current: Boolean(step?.current && step.generation === tool.generation && step.retryCount === tool.retryCount && step.iterationIndex === tool.iterationIndex),
        observedAt: tool.observedAt, startedAt: tool.startedAt, finishedAt: tool.finishedAt,
        allowedIntervalMs: Math.min(policy.idleTimeoutMs, tool.startedAt.getTime() + policy.maxDurationMs - tool.observedAt.getTime()) });
    }
    for (const step of s.steps) {
      const drain = stepDrain.get(step.id);
      if (drain?.interrupted) {
        step.stepDrainInterrupted = true;
        step.stepDrainInterruptedAt = drain.finishedAt;
      }
    }
    return s;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** [목적] 한 회사의 대상 미션을 기록 없이 평가한다. [입력] DB, 회사/미션 ID, 평가 시각.
 * [출력] 판정 또는 비대상/범위 밖이면 null. [연결] 읽기 전용 스냅숏과 순수 분류기.
 * [주의] 쓰기·기록·깨우기 없음. [수정시 영향] 관찰용 호출자만 해당하며 기록 경로와 분리한다.
 */
export async function evaluateMissionOversightForMission(db: Db, companyId: string, missionId: string, now: Date): Promise<CadenceVerdict | null> {
  const snapshot = await readMissionCadenceSnapshot(db, companyId, missionId, now);
  return snapshot ? evaluateMissionOversightCadence(snapshot, now) : null;
}

/** Existing structured audit stream, isolated entity type (not mission/issue), no
 * live/plugin events. Deterministic UUID primary key + ON CONFLICT DO NOTHING:
 * exactly one immutable verdict per company/mission/5m tick/input fingerprint.
 * Different ticks retain separate observations; same-tick changed inputs retain
 * separate generations. No migration/db:migrate required. Fingerprints exclude
 * shadow records, so the observer cannot invalidate its own input generation.
 */
export async function persistMissionCadenceShadow(db: Db, s: CadenceSnapshot, sweepAt: Date, verdict: CadenceVerdict): Promise<void> {
  const sweepTick = Math.floor(sweepAt.getTime() / (5 * 60_000));
  const hex = createHash("sha256").update(JSON.stringify([OVERSIGHT_SHADOW_ACTION, s.mission.companyId,
    s.mission.id, sweepTick, verdict.inputGeneration.fingerprint])).digest("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '2000ms'`);
    await tx.execute(sql`set local lock_timeout = '2000ms'`);
    await tx.insert(activityLog).values({ id, companyId: s.mission.companyId, actorType: "system", actorId: "mission-oversight-shadow",
      action: OVERSIGHT_SHADOW_ACTION, entityType: "mission_oversight_shadow", entityId: s.mission.id,
      details: { ...verdict, companyId: s.mission.companyId, missionId: s.mission.id, sweepTick, sweepAt: sweepAt.toISOString() }, createdAt: sweepAt })
      .onConflictDoNothing({ target: activityLog.id });
  });
}

export async function recordActiveMissionCadenceShadow(db: Db, sweepAt: Date): Promise<void> {
  const active = await db.select({ id: missions.id, companyId: missions.companyId }).from(missions)
    .where(inArray(missions.status, ["active", "planning"]));
  for (const mission of active) {
    try {
      const snapshot = await readMissionCadenceSnapshot(db, mission.companyId, mission.id, sweepAt);
      if (snapshot) await persistMissionCadenceShadow(db, snapshot, sweepAt, evaluateMissionOversightCadence(snapshot, sweepAt));
    } catch (err) {
      // A bad input/store for one mission cannot prevent observations of others.
      logger.warn({ err, missionId: mission.id }, "Mission oversight cadence shadow mission observation failed");
    }
  }
}
