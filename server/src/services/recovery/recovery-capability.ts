import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import {
  createDurableCapabilityAuditSink,
  type RecoveryCapabilityActor,
  type RecoveryCapabilityAuditEvent,
  type RecoveryCapabilityAuditSink,
} from "./recovery-capability-audit.js";
import {
  DEFAULT_RECOVERY_CAPABILITY_TTL_MS,
  getRecoveryCapability,
} from "./recovery-capability-table.js";

export { DEFAULT_RECOVERY_CAPABILITY_TTL_MS } from "./recovery-capability-table.js";
export { createDurableCapabilityAuditSink } from "./recovery-capability-audit.js";
export type {
  RecoveryCapabilityActor,
  RecoveryCapabilityAuditEvent,
  RecoveryCapabilityAuditSink,
} from "./recovery-capability-audit.js";

export interface IssueRecoveryCapabilityInput {
  companyId: string;
  missionId: string;
  stepRunId: string;
  actionType: string;
  resourceRef?: string;
  optionId: string;
  evidenceRefs?: readonly string[];
  ttlMs?: number;
  actor: RecoveryCapabilityActor;
  reason: string;
}

export interface ConsumeRecoveryCapabilityInput {
  token: string;
  companyId: string;
  missionId: string;
  stepRunId: string;
  actionType: string;
  resourceRef?: string;
  actor: RecoveryCapabilityActor;
  reason: string;
}

export interface IssuedRecoveryCapability {
  capabilityId: string;
  token: string;
  companyId: string;
  missionId: string;
  stepRunId: string;
  actionType: string;
  executor: "system" | "owner" | "operator";
  resourceRef: string | null;
  optionId: string;
  evidenceRefs: string[];
  approvedBy: RecoveryCapabilityActor;
  issuedAt: string;
  expiresAt: string;
  oneShot: boolean;
}

export type RecoveryCapabilityIssueResult =
  | { status: 201; capability: IssuedRecoveryCapability; audit: RecoveryCapabilityAuditEvent }
  | { status: 400 | 403 | 422; code: string; result: "rejected"; audit: RecoveryCapabilityAuditEvent };

export type RecoveryCapabilityConsumeResult =
  | { status: 200; result: "consumed"; capabilityId: string; audit: RecoveryCapabilityAuditEvent }
  | {
      status: 403 | 404 | 409 | 410;
      code: "capability_scope_mismatch" | "capability_executor_mismatch" | "capability_not_found" | "capability_already_consumed" | "capability_expired";
      result: "rejected";
      audit: RecoveryCapabilityAuditEvent;
    };

interface StoredRecoveryCapability {
  capabilityId: string;
  tokenHash: string;
  companyId: string;
  missionId: string;
  stepRunId: string;
  actionType: string;
  executor: "system" | "owner" | "operator";
  riskClass: "low" | "high";
  resourceRef: string | null;
  optionId: string;
  evidenceRefs: string[];
  approvedBy: RecoveryCapabilityActor;
  issuedAtMs: number;
  expiresAtMs: number;
  oneShot: boolean;
  consumedAtMs: number | null;
}

export interface RecoveryCapabilityServiceOptions {
  now?: () => Date;
  db?: Db;
  auditSink?: RecoveryCapabilityAuditSink;
}

type AuditInput = Omit<RecoveryCapabilityAuditEvent, "createdAt" | "requestKey"> & { requestKey?: string };

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const copyActor = (actor: RecoveryCapabilityActor): RecoveryCapabilityActor => ({ type: actor.type, id: actor.id });
const copyNullableActor = (actor: RecoveryCapabilityActor | null): RecoveryCapabilityActor | null =>
  actor ? copyActor(actor) : null;
const canIssue = (actor: RecoveryCapabilityActor, riskClass: "low" | "high") =>
  actor.type === "operator" || ((actor.type === "lead" || actor.type === "policy") && riskClass === "low");
const riskClassForAction = (actionType: string): "low" | "high" => {
  const lookup = getRecoveryCapability(actionType);
  return lookup.status === "registered" ? lookup.registration.riskClass : "high";
};

export function createRecoveryCapabilityService(options: RecoveryCapabilityServiceOptions = {}) {
  const now = options.now ?? (() => new Date());
  const auditSink = options.auditSink ?? (options.db ? createDurableCapabilityAuditSink(options.db) : undefined);
  const capabilities = new Map<string, StoredRecoveryCapability>();
  const auditEvents: RecoveryCapabilityAuditEvent[] = [];

  const appendAudit = async (event: AuditInput): Promise<RecoveryCapabilityAuditEvent> => {
    const full: RecoveryCapabilityAuditEvent = Object.freeze({
      ...event,
      actor: copyActor(event.actor),
      approvedBy: copyNullableActor(event.approvedBy),
      requestKey: event.requestKey ?? `capability-event-${randomUUID()}`,
      createdAt: now().toISOString(),
    });
    await auditSink?.(full);
    auditEvents.push(full);
    return full;
  };

  const rejectConsume = async (
    input: ConsumeRecoveryCapabilityInput,
    status: 403 | 404 | 409 | 410,
    code: "capability_scope_mismatch" | "capability_executor_mismatch" | "capability_not_found" | "capability_already_consumed" | "capability_expired",
    stored: StoredRecoveryCapability | null,
  ): Promise<RecoveryCapabilityConsumeResult> => ({
    status,
    code,
    result: "rejected",
    audit: await appendAudit({
      eventType: "reject",
      result: code === "capability_expired" ? "expired" : "denied",
      capabilityId: stored?.capabilityId ?? null,
      companyId: stored?.companyId ?? input.companyId,
      missionId: stored?.missionId ?? input.missionId,
      stepRunId: stored?.stepRunId ?? input.stepRunId,
      actionType: input.actionType,
      riskClass: stored?.riskClass ?? riskClassForAction(input.actionType),
      optionId: stored?.optionId ?? null,
      approvedBy: stored?.approvedBy ?? null,
      actor: input.actor,
      reason: input.reason,
      code,
    }),
  });

  const issue = async (input: IssueRecoveryCapabilityInput): Promise<RecoveryCapabilityIssueResult> => {
    const lookup = getRecoveryCapability(input.actionType);
    const riskClass = lookup.status === "registered" ? lookup.registration.riskClass : "high";
    const auditBase = {
      companyId: input.companyId,
      missionId: input.missionId,
      stepRunId: input.stepRunId,
      actionType: input.actionType,
      riskClass,
      optionId: input.optionId,
      approvedBy: input.actor,
      actor: input.actor,
      reason: input.reason,
    };
    if (lookup.status === "unregistered") {
      const audit = await appendAudit({ ...auditBase, eventType: "reject", result: "denied", capabilityId: null, code: "unregistered_action" });
      return { status: 422, code: "unregistered_action", result: "rejected", audit };
    }
    if (!canIssue(input.actor, lookup.registration.riskClass)) {
      const audit = await appendAudit({ ...auditBase, eventType: "reject", result: "denied", capabilityId: null, code: "approver_not_allowed" });
      return { status: 403, code: "approver_not_allowed", result: "rejected", audit };
    }
    if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
      const audit = await appendAudit({ ...auditBase, eventType: "reject", result: "denied", capabilityId: null, code: "invalid_ttl" });
      return { status: 400, code: "invalid_ttl", result: "rejected", audit };
    }

    const issuedAtMs = now().getTime();
    const ttlMs = Math.min(input.ttlMs ?? lookup.registration.ttlMs, lookup.registration.ttlMs);
    const capabilityId = `cap-${randomUUID()}`;
    const token = randomUUID();
    const stored: StoredRecoveryCapability = {
      capabilityId,
      tokenHash: hashToken(token),
      companyId: input.companyId,
      missionId: input.missionId,
      stepRunId: input.stepRunId,
      actionType: input.actionType,
      executor: lookup.registration.executor,
      riskClass: lookup.registration.riskClass,
      resourceRef: input.resourceRef ?? null,
      optionId: input.optionId,
      evidenceRefs: [...(input.evidenceRefs ?? [])],
      approvedBy: copyActor(input.actor),
      issuedAtMs,
      expiresAtMs: issuedAtMs + ttlMs,
      oneShot: lookup.registration.oneShot,
      consumedAtMs: null,
    };
    const audit = await appendAudit({ ...auditBase, eventType: "issue", result: "issued", capabilityId });
    capabilities.set(stored.tokenHash, stored);

    return {
      status: 201,
      capability: {
        capabilityId,
        token,
        companyId: stored.companyId,
        missionId: stored.missionId,
        stepRunId: stored.stepRunId,
        actionType: stored.actionType,
        executor: stored.executor,
        resourceRef: stored.resourceRef,
        optionId: stored.optionId,
        evidenceRefs: [...stored.evidenceRefs],
        approvedBy: copyActor(stored.approvedBy),
        issuedAt: new Date(stored.issuedAtMs).toISOString(),
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        oneShot: stored.oneShot,
      },
      audit,
    };
  };

  const consume = async (input: ConsumeRecoveryCapabilityInput): Promise<RecoveryCapabilityConsumeResult> => {
    const stored = capabilities.get(hashToken(input.token));
    if (!stored) return rejectConsume(input, 404, "capability_not_found", null);
    if (stored.consumedAtMs !== null) return rejectConsume(input, 409, "capability_already_consumed", stored);
    if (now().getTime() >= stored.expiresAtMs) return rejectConsume(input, 410, "capability_expired", stored);
    if (stored.executor !== input.actor.type) return rejectConsume(input, 403, "capability_executor_mismatch", stored);

    const scopeMatches = stored.companyId === input.companyId
      && stored.missionId === input.missionId
      && stored.stepRunId === input.stepRunId
      && stored.actionType === input.actionType
      && stored.resourceRef === (input.resourceRef ?? null);
    if (!scopeMatches) return rejectConsume(input, 403, "capability_scope_mismatch", stored);

    if (stored.oneShot) stored.consumedAtMs = now().getTime();
    const audit = await appendAudit({
      eventType: "consume",
      result: "consumed",
      capabilityId: stored.capabilityId,
      companyId: stored.companyId,
      missionId: stored.missionId,
      stepRunId: stored.stepRunId,
      actionType: stored.actionType,
      riskClass: stored.riskClass,
      optionId: stored.optionId,
      approvedBy: stored.approvedBy,
      actor: input.actor,
      reason: input.reason,
    });
    return { status: 200, result: "consumed", capabilityId: stored.capabilityId, audit };
  };

  return {
    issue,
    consume,
    get auditEvents(): readonly RecoveryCapabilityAuditEvent[] {
      return auditEvents.map((event) => ({
        ...event,
        actor: copyActor(event.actor),
        approvedBy: copyNullableActor(event.approvedBy),
      }));
    },
  };
}
