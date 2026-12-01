import { describe, expect, it } from "vitest";
import { recoveryOptionSchema } from "@paperclipai/shared/validators/recovery-option";
import {
  RECOVERY_RISK_TABLE,
  lookupRecoveryRisk,
  revalidateRecoveryOptionRisk,
} from "../services/recovery/recovery-risk-table.js";
import {
  RECOVERY_CAPABILITY_TABLE,
  getRecoveryCapability,
} from "../services/recovery/recovery-capability-table.js";
import {
  DEFAULT_RECOVERY_CAPABILITY_TTL_MS,
  createRecoveryCapabilityService,
} from "../services/recovery/recovery-capability.js";

const validOption = {
  optionId: "opt-12ab34cd",
  cause: {
    summary: "recorded CMS intent was never applied",
    fingerprint: "publish|cms-ingest-400|2026-12-01-tech-blog:1",
    evidenceRefs: ["issue:RES-13344#c812e0714", "stepRun:00fd7122"],
  },
  previousAttempts: [{
    action: "retry_source_issue",
    at: "2026-12-01T00:27:56Z",
    failedBecause: "the recorded intent remained unapplied",
    evidenceRefs: ["heartbeatRun:3df8d1d0"],
  }],
  action: {
    type: "cms.intent.reapply",
    args: { commandKey: "2026-12-01-tech-blog:1", releaseId: "rel-1", versionId: 3252 },
  },
  preconditions: ["releaseId rel-1 is recorded and not applied"],
  expectedOutcome: "publish step completes and verification returns 200",
  risk: "low",
  executor: "system",
  needsHuman: false,
  whyThisResolvesCause: "re-apply is idempotent on commandKey and closes the recorded-to-applied gap",
  cost: { runs: 0, tokens: 0, externalCalls: 1 },
} as const;

describe("recoveryOptionSchema", () => {
  it("accepts a valid RecoveryOption with the §2.4 field names", () => {
    const parsed = recoveryOptionSchema.safeParse(validOption);

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.action.type).toBe("cms.intent.reapply");
      expect(parsed.data.previousAttempts[0]?.failedBecause).toContain("recorded intent");
      expect(parsed.data.cost).toEqual({ runs: 0, tokens: 0, externalCalls: 1 });
    }
  });

  it.each([
    ["unknown risk", { ...validOption, risk: "medium" }],
    ["missing why", { ...validOption, whyThisResolvesCause: "" }],
    ["empty precondition", { ...validOption, preconditions: [""] }],
    ["negative cost", { ...validOption, cost: { runs: -1, tokens: 0, externalCalls: 0 } }],
    ["unknown key", { ...validOption, analystNote: "trust me" }],
  ])("rejects %s", (_name, candidate) => {
    expect(recoveryOptionSchema.safeParse(candidate).success).toBe(false);
  });

  it("requires every previousAttempts entry to carry a failure reason", () => {
    const missing = {
      ...validOption,
      previousAttempts: [{ action: "retry_source_issue", at: "2026-12-01T00:27:56Z", evidenceRefs: [] }],
    };
    const empty = {
      ...validOption,
      previousAttempts: [{ action: "retry_source_issue", at: "2026-12-01T00:27:56Z", failedBecause: " ", evidenceRefs: [] }],
    };

    expect(recoveryOptionSchema.safeParse(missing).success).toBe(false);
    expect(recoveryOptionSchema.safeParse(empty).success).toBe(false);
  });
});

describe("recovery risk revalidation", () => {
  it("accepts risk only when it equals the mechanical table value", () => {
    const result = revalidateRecoveryOptionRisk(validOption);

    expect(result).toMatchObject({ status: "valid", displayable: true });
  });

  it("rejects analyst-lowered risk even when low/high is schema-valid", () => {
    const highRiskOption = {
      ...validOption,
      action: { type: "restart-workflow-from-start", args: { workflowRunId: "run-1" } },
      risk: "low",
      executor: "system",
      needsHuman: true,
    };

    const result = revalidateRecoveryOptionRisk(highRiskOption);

    expect(result).toMatchObject({ status: "invalid", code: "risk_mismatch", displayable: false });
  });

  it("rejects an action that has no registered capability", () => {
    const result = revalidateRecoveryOptionRisk({
      ...validOption,
      action: { type: "deploy.production.now", args: {} },
    });

    expect(result).toMatchObject({ status: "invalid", code: "unregistered_action", displayable: false });
  });
});

describe("recovery risk table", () => {
  it.each([
    ["retry_source_issue", "low", "system", "policy"],
    ["register_artifact_provenance", "low", "system", "policy"],
    ["cms.intent.reapply", "low", "system", "policy"],
    ["resume_skipped_dependents", "low", "system", "policy"],
    ["adopt_producer_edits", "low", "owner", "lead"],
    ["resume_mission", "low", "owner", "lead"],
    ["recover_artifact", "low", "owner", "lead"],
    ["reassign_owner", "low", "owner", "lead"],
    ["restart-workflow-from-start", "high", "system", "operator"],
    ["cancel_mission", "high", "system", "operator"],
    ["modify_execution_input", "high", "owner", "operator"],
    ["expand_cms_destination", "high", "system", "operator"],
    ["access_privileged_resource", "high", "operator", "operator"],
  ])("maps %s to the documented §4 class", (action, riskClass, executor, approver) => {
    expect(RECOVERY_RISK_TABLE[action]).toMatchObject({ riskClass, executor, approver });
  });

  it("marks unknown actions unregistered and not displayable", () => {
    expect(lookupRecoveryRisk("unknown.action")).toEqual({
      status: "unregistered",
      actionType: "unknown.action",
      riskClass: "high",
      displayable: false,
    });
  });
});

describe("recovery capability table", () => {
  it("keeps risk actions and registered capabilities in 1:1 correspondence", () => {
    expect(Object.keys(RECOVERY_CAPABILITY_TABLE).sort()).toEqual(Object.keys(RECOVERY_RISK_TABLE).sort());
  });

  it("registers action metadata with executor, scope, ttlMs, oneShot, and riskClass", () => {
    expect(getRecoveryCapability("cms.intent.reapply")).toMatchObject({
      status: "registered",
      displayable: true,
      registration: {
        executor: "system",
        scope: "company+mission+stepRun+action",
        ttlMs: DEFAULT_RECOVERY_CAPABILITY_TTL_MS,
        oneShot: true,
        riskClass: "low",
      },
    });
  });

  it("marks unknown actions not displayable", () => {
    expect(getRecoveryCapability("unknown.action")).toEqual({
      status: "unregistered",
      actionType: "unknown.action",
      displayable: false,
    });
  });
});

describe("recovery capability issue/consume", () => {
  const actor = { type: "lead", id: "lead-t155" } as const;
  const baseIssue = {
    companyId: "company-1",
    missionId: "mission-1",
    stepRunId: "step-run-1",
    actionType: "cms.intent.reapply",
    resourceRef: "cms-intent:2026-12-01-tech-blog:1",
    optionId: "opt-12ab34cd",
    actor,
    reason: "operator approved the exact recovery option",
  } as const;

  function harness(startMs = 1_733_000_000_000) {
    let nowMs = startMs;
    const service = createRecoveryCapabilityService({ now: () => new Date(nowMs) });
    return { service, advance(ms: number) { nowMs += ms; }, nowMs: () => nowMs, startMs };
  }

  it("issues a mission+stepRun+action capability with default 15 minute TTL", async () => {
    const { service, startMs } = harness();
    const result = await service.issue(baseIssue);

    expect(result.status).toBe(201);
    if (result.status !== 201) return;
    expect(result.capability).toMatchObject({
      missionId: "mission-1",
      stepRunId: "step-run-1",
      actionType: "cms.intent.reapply",
      oneShot: true,
    });
    expect(new Date(result.capability.expiresAt).getTime() - startMs).toBe(DEFAULT_RECOVERY_CAPABILITY_TTL_MS);
    expect(result.capability.token).toEqual(expect.any(String));
    expect(service.auditEvents.at(-1)).toMatchObject({
      eventType: "issue",
      actor,
      approvedBy: actor,
      optionId: baseIssue.optionId,
      reason: baseIssue.reason,
      result: "issued",
    });
    expect(service.auditEvents.at(-1)).not.toHaveProperty("token");
  });

  it("rejects a lead attempt to issue a high-risk capability", async () => {
    const { service } = harness();

    const result = await service.issue({
      ...baseIssue,
      actionType: "restart-workflow-from-start",
      resourceRef: undefined,
      reason: "lead tried to approve high-risk restart",
    });

    expect(result).toMatchObject({ status: 403, code: "approver_not_allowed" });
    expect(service.auditEvents.at(-1)).toMatchObject({
      eventType: "reject",
      actor,
      approvedBy: actor,
      optionId: baseIssue.optionId,
      reason: "lead tried to approve high-risk restart",
      result: "denied",
    });
  });

  it("consumes once successfully and rejects a second consume with 409", async () => {
    const { service } = harness();
    const issued = await service.issue(baseIssue);
    if (issued.status !== 201) throw new Error("issue failed");
    const consumeInput = {
      token: issued.capability.token,
      companyId: "company-1",
      missionId: "mission-1",
      stepRunId: "step-run-1",
      actionType: "cms.intent.reapply",
      resourceRef: "cms-intent:2026-12-01-tech-blog:1",
      actor: { type: "system", id: "workflow-worker" },
      reason: "execute approved recovery action",
    } as const;

    expect(await service.consume({ ...consumeInput, actor: { type: "owner", id: "owner-1" } })).toMatchObject({ status: 403, code: "capability_executor_mismatch" });
    expect(await service.consume(consumeInput)).toMatchObject({ status: 200, result: "consumed" });
    expect(await service.consume(consumeInput)).toMatchObject({ status: 409, code: "capability_already_consumed" });
    expect(service.auditEvents.map((event) => event.eventType)).toEqual(["issue", "reject", "consume", "reject"]);
  });

  it("rejects an expired capability with 410", async () => {
    const { service, advance } = harness();
    const issued = await service.issue(baseIssue);
    if (issued.status !== 201) throw new Error("issue failed");
    advance(DEFAULT_RECOVERY_CAPABILITY_TTL_MS + 1);

    const result = await service.consume({
      token: issued.capability.token,
      companyId: "company-1",
      missionId: "mission-1",
      stepRunId: "step-run-1",
      actionType: "cms.intent.reapply",
      actor: { type: "system", id: "workflow-worker" },
      reason: "late retry",
    });

    expect(result).toMatchObject({ status: 410, code: "capability_expired" });
  });

  it("rejects use in another mission with 403 and writes actor/reason audit", async () => {
    const { service } = harness();
    const issued = await service.issue(baseIssue);
    if (issued.status !== 201) throw new Error("issue failed");

    const result = await service.consume({
      token: issued.capability.token,
      companyId: "company-1",
      missionId: "mission-2",
      stepRunId: "step-run-1",
      actionType: "cms.intent.reapply",
      actor: { type: "system", id: "workflow-worker" },
      reason: "attempted cross-mission use",
    });

    expect(result).toMatchObject({ status: 403, code: "capability_scope_mismatch" });
    expect(service.auditEvents.at(-1)).toMatchObject({
      eventType: "reject",
      actor: { type: "system", id: "workflow-worker" },
      reason: "attempted cross-mission use",
      result: "denied",
    });
  });
});
