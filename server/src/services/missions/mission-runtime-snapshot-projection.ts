// server/src/services/missions/mission-runtime-snapshot-projection.ts
//
// Column projections and row bounds for the mission runtime snapshot read model.
// Keep operational scalar/identity/state fields intact while excluding TOAST-heavy
// JSON/output payloads that the snapshot readback does not consume as control data.

import {
  heartbeatRuns,
  workflowRuns,
  workflowStepRuns,
  workflowTransitionEvents,
} from "@paperclipai/db";

export const MISSION_RUNTIME_SNAPSHOT_LIMITS = {
  workflowRuns: 100,
  workflowStepRuns: 500,
  transitionEvents: 200,
  wakeupRequests: 200,
  heartbeatRuns: 200,
  planSubmissions: 100,
  planQaVerdicts: 100,
  planArtifacts: 100,
  recentComments: 50,
} as const;

export const missionRuntimeSnapshotWorkflowRunColumns = {
  id: workflowRuns.id,
  workflowId: workflowRuns.workflowId,
  companyId: workflowRuns.companyId,
  missionId: workflowRuns.missionId,
  status: workflowRuns.status,
  dispatchAuthorityVersion: workflowRuns.dispatchAuthorityVersion,
  originalStatus: workflowRuns.originalStatus,
  triggeredBy: workflowRuns.triggeredBy,
  triggerSource: workflowRuns.triggerSource,
  runDate: workflowRuns.runDate,
  runNumber: workflowRuns.runNumber,
  runLabel: workflowRuns.runLabel,
  parentIssueId: workflowRuns.parentIssueId,
  parentRunId: workflowRuns.parentRunId,
  parentStepRunId: workflowRuns.parentStepRunId,
  rootRunId: workflowRuns.rootRunId,
  scheduledSlotId: workflowRuns.scheduledSlotId,
  legacyPluginRunEntityId: workflowRuns.legacyPluginRunEntityId,
  metadata: workflowRuns.metadata,
  startedAt: workflowRuns.startedAt,
  completedAt: workflowRuns.completedAt,
  childStartToken: workflowRuns.childStartToken,
  childStartLeaseExpiresAt: workflowRuns.childStartLeaseExpiresAt,
  childStartDeadlineAt: workflowRuns.childStartDeadlineAt,
  childStartMaterializedAt: workflowRuns.childStartMaterializedAt,
  createdAt: workflowRuns.createdAt,
} as const;

export const missionRuntimeSnapshotWorkflowStepRunColumns = {
  id: workflowStepRuns.id,
  workflowRunId: workflowStepRuns.workflowRunId,
  stepId: workflowStepRuns.stepId,
  issueId: workflowStepRuns.issueId,
  status: workflowStepRuns.status,
  originalStatus: workflowStepRuns.originalStatus,
  agentName: workflowStepRuns.agentName,
  retryCount: workflowStepRuns.retryCount,
  statusTransitionVersion: workflowStepRuns.statusTransitionVersion,
  dispatchAuthorityKind: workflowStepRuns.dispatchAuthorityKind,
  executionGeneration: workflowStepRuns.executionGeneration,
  dispatchOwnerWakeupRequestId: workflowStepRuns.dispatchOwnerWakeupRequestId,
  dispatchOwnerHeartbeatRunId: workflowStepRuns.dispatchOwnerHeartbeatRunId,
  evidenceReadyAt: workflowStepRuns.evidenceReadyAt,
  dispatchReadyAt: workflowStepRuns.dispatchReadyAt,
  iterationIndex: workflowStepRuns.iterationIndex,
  sessionId: workflowStepRuns.sessionId,
  lastDispatchAttemptAt: workflowStepRuns.lastDispatchAttemptAt,
  lastDispatchAcceptedAt: workflowStepRuns.lastDispatchAcceptedAt,
  lastDispatchErrorAt: workflowStepRuns.lastDispatchErrorAt,
  lastDispatchErrorSummary: workflowStepRuns.lastDispatchErrorSummary,
  lastDispatchRequestId: workflowStepRuns.lastDispatchRequestId,
  legacyPluginStepEntityId: workflowStepRuns.legacyPluginStepEntityId,
  startedAt: workflowStepRuns.startedAt,
  completedAt: workflowStepRuns.completedAt,
} as const;

export const missionRuntimeSnapshotHeartbeatRunColumns = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  agentId: heartbeatRuns.agentId,
  issueId: heartbeatRuns.issueId,
  invocationSource: heartbeatRuns.invocationSource,
  triggerDetail: heartbeatRuns.triggerDetail,
  status: heartbeatRuns.status,
  startedAt: heartbeatRuns.startedAt,
  finishedAt: heartbeatRuns.finishedAt,
  error: heartbeatRuns.error,
  wakeupRequestId: heartbeatRuns.wakeupRequestId,
  workflowStepRunId: heartbeatRuns.workflowStepRunId,
  workflowExecutionGeneration: heartbeatRuns.workflowExecutionGeneration,
  executionScopeKind: heartbeatRuns.executionScopeKind,
  executionEpoch: heartbeatRuns.executionEpoch,
  executionToken: heartbeatRuns.executionToken,
  executorOwnerId: heartbeatRuns.executorOwnerId,
  executorOwnerLeaseEpoch: heartbeatRuns.executorOwnerLeaseEpoch,
  executorOwnerLeaseToken: heartbeatRuns.executorOwnerLeaseToken,
  executorOwnerLeaseExpiresAt: heartbeatRuns.executorOwnerLeaseExpiresAt,
  executorOwnerAcknowledgedAt: heartbeatRuns.executorOwnerAcknowledgedAt,
  executorOwnerReleasedAt: heartbeatRuns.executorOwnerReleasedAt,
  terminalOutcome: heartbeatRuns.terminalOutcome,
  terminalDecidedAt: heartbeatRuns.terminalDecidedAt,
  terminalDecisionSource: heartbeatRuns.terminalDecisionSource,
  finalizationVersion: heartbeatRuns.finalizationVersion,
  settledAt: heartbeatRuns.settledAt,
  exitCode: heartbeatRuns.exitCode,
  signal: heartbeatRuns.signal,
  sessionIdBefore: heartbeatRuns.sessionIdBefore,
  sessionIdAfter: heartbeatRuns.sessionIdAfter,
  logStore: heartbeatRuns.logStore,
  logRef: heartbeatRuns.logRef,
  logBytes: heartbeatRuns.logBytes,
  logSha256: heartbeatRuns.logSha256,
  logCompressed: heartbeatRuns.logCompressed,
  errorCode: heartbeatRuns.errorCode,
  externalRunId: heartbeatRuns.externalRunId,
  processPid: heartbeatRuns.processPid,
  processStartedAt: heartbeatRuns.processStartedAt,
  retryOfRunId: heartbeatRuns.retryOfRunId,
  processLossRetryCount: heartbeatRuns.processLossRetryCount,
  createdAt: heartbeatRuns.createdAt,
  updatedAt: heartbeatRuns.updatedAt,
} as const;

export const missionRuntimeSnapshotTransitionEventColumns = {
  id: workflowTransitionEvents.id,
  companyId: workflowTransitionEvents.companyId,
  missionId: workflowTransitionEvents.missionId,
  workflowRunId: workflowTransitionEvents.workflowRunId,
  workflowStepRunId: workflowTransitionEvents.workflowStepRunId,
  issueId: workflowTransitionEvents.issueId,
  wakeupRequestId: workflowTransitionEvents.wakeupRequestId,
  heartbeatRunId: workflowTransitionEvents.heartbeatRunId,
  executionGeneration: workflowTransitionEvents.executionGeneration,
  dispatchOwnerHeartbeatRunId: workflowTransitionEvents.dispatchOwnerHeartbeatRunId,
  executorOwnerId: workflowTransitionEvents.executorOwnerId,
  finalizationVersion: workflowTransitionEvents.finalizationVersion,
  eventType: workflowTransitionEvents.eventType,
  layer: workflowTransitionEvents.layer,
  fromStatus: workflowTransitionEvents.fromStatus,
  toStatus: workflowTransitionEvents.toStatus,
  decision: workflowTransitionEvents.decision,
  verdict: workflowTransitionEvents.verdict,
  reason: workflowTransitionEvents.reason,
  reasonCode: workflowTransitionEvents.reasonCode,
  correlationId: workflowTransitionEvents.correlationId,
  idempotencyKey: workflowTransitionEvents.idempotencyKey,
  payload: workflowTransitionEvents.payload,
  createdAt: workflowTransitionEvents.createdAt,
} as const;

export type MissionRuntimeSnapshotWorkflowRunRow = Pick<
  typeof workflowRuns.$inferSelect,
  keyof typeof missionRuntimeSnapshotWorkflowRunColumns
>;
export type MissionRuntimeSnapshotWorkflowStepRunRow = Pick<
  typeof workflowStepRuns.$inferSelect,
  keyof typeof missionRuntimeSnapshotWorkflowStepRunColumns
>;
export type MissionRuntimeSnapshotHeartbeatRunRow = Pick<
  typeof heartbeatRuns.$inferSelect,
  keyof typeof missionRuntimeSnapshotHeartbeatRunColumns
>;
export type MissionRuntimeSnapshotTransitionEventRow = Pick<
  typeof workflowTransitionEvents.$inferSelect,
  keyof typeof missionRuntimeSnapshotTransitionEventColumns
>;
