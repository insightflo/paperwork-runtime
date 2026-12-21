import { and, eq, like, ne } from "drizzle-orm";
import { activityLog, agents, operatorDecisions, type Db } from "@paperwork/db";
import { runChildProcess } from "@paperwork/adapter-utils/server-utils";
import type { CreateOperatorDecisionInput } from "@paperwork/shared/types/operator-decision";
import { evaluateDevinCliHealth, type DevinCliHealthReport } from "./devin-cli-health.js";
import { operatorDecisionWriteService } from "./operator-decisions-write.js";

const DEVIN_CLI_HEALTH_ACTOR = "system:devin-cli-health";
const DEVIN_CLI_REQUEST_PREFIX = "devincli:";
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

export type DevinCliHealthProbeOptions = {
  command?: string; cwd?: string; env?: Record<string, string>; timeoutMs?: number;
};
export type DevinCliHealthProbeResult = DevinCliHealthReport & { command: string; checkedAt: string };
export type DevinCliHealthProbe = (opts?: DevinCliHealthProbeOptions) => Promise<DevinCliHealthReport & Partial<Pick<DevinCliHealthProbeResult, "command" | "checkedAt">>>;
export type SyncDevinCliHealthOptions = DevinCliHealthProbeOptions & {
  forceCheck?: boolean;
  probe?: DevinCliHealthProbe;
};
export type DevinCliHealthSyncResult = {
  companyId: string; requestKey: string; probed: boolean; activeAgentCount: number;
  readyForPaperwork: boolean | null; cardsCreated: number; cardsResolved: number; error?: string;
};

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
function combinedOutput(result: { stdout: string; stderr: string }): string {
  return [result.stdout, result.stderr].filter(Boolean).join("\n");
}

async function runProbeCommand(
  label: string,
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const result = await runChildProcess(
      `devin-cli-health-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      command,
      args,
      { cwd: opts.cwd, env: opts.env, timeoutSec: opts.timeoutMs / 1000, graceSec: 1, onLog: async () => {} },
    );
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode ?? 1 };
  } catch (error) {
    return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}

export async function probeDevinCliHealth(
  opts: DevinCliHealthProbeOptions = {},
): Promise<DevinCliHealthProbeResult> {
  const command = opts.command?.trim() || "devin";
  const probeOptions = {
    cwd: opts.cwd ?? process.cwd(), env: opts.env ?? {}, timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
  };
  const [versionProbe, helpProbe] = await Promise.all([
    runProbeCommand("version", command, ["--version"], probeOptions),
    runProbeCommand("help", command, ["--help"], probeOptions),
  ]);
  const report = evaluateDevinCliHealth({
    versionOutput: combinedOutput(versionProbe),
    helpOutput: combinedOutput(helpProbe),
    exitCode: versionProbe.exitCode,
  });
  return { ...report, command, checkedAt: new Date().toISOString() };
}

function configuredCommand(adapterConfig: unknown): string | undefined {
  if (!adapterConfig || typeof adapterConfig !== "object" || Array.isArray(adapterConfig)) return undefined;
  const command = (adapterConfig as Record<string, unknown>).command;
  return typeof command === "string" && command.trim() ? command.trim() : undefined;
}

function buildOutageDecisionInput(input: {
  companyId: string; requestKey: string; report: DevinCliHealthProbeResult; agentNames: string[];
}): CreateOperatorDecisionInput {
  const missingFlags = input.report.missingFlags.length > 0 ? input.report.missingFlags.join(", ") : "none";
  const version = input.report.version ?? "unknown";
  const affectedCount = input.agentNames.length;
  const affectedAgents = input.agentNames.length > 0 ? clip(input.agentNames.join(", "), 500) : "none";
  const remediation = "Check that ~/.local/share/devin/cli/_versions/current points to the intended Devin CLI, then run `devin --version`.";
  const title = clip(`Devin CLI outage — ${input.report.command}`, 200);
  const description = clip([
    "Devin CLI health check failed for devin_local execution. Devin CLI 상태 점검에 실패해 devin_local 실행이 불가능합니다.",
    `Command: ${input.report.command}`,
    `Version: ${version}`,
    `Missing flags: ${missingFlags}`,
    `Affected devin_local agents (${affectedCount}): ${affectedAgents}`,
    `Remediation/복구 힌트: ${remediation}`,
  ].join("\n"), 4_000);
  return {
    schemaVersion: 1, requestKey: input.requestKey, priority: "high", interactionType: "single_select",
    title, description, sourceType: "provider_quota_outage", sourceId: input.requestKey,
    sourceContext: {
      missionId: null, workflowId: null, workflowRunId: null, artifactRefs: [],
      rootCause: "devin_cli_not_ready", failureKey: clip(`${input.requestKey}:${input.report.command}:${version}:${missingFlags}:agents:${affectedCount}:${affectedAgents}`, 500),
    },
    definition: {
      options: [
        {
          id: "remediate-cli", label: "CLI 복구 후 확인",
          description: "Devin CLI 설치·심링크·필수 플래그를 복구한 뒤 상태를 다시 확인합니다.",
          facts: [{ label: "선택 시 결과", value: "운영자가 CLI 복구를 진행하고 다음 자동 점검에서 복구 여부가 반영됩니다.", status: "known" }],
          evidenceRefs: [], recommended: true,
          recommendationReason: "실행 CLI가 복구되어야 devin_local 에이전트가 다시 dispatch 될 수 있습니다.",
        },
        {
          id: "hold", label: "나중에 확인", description: "즉시 조치하지 않고 카드만 기록합니다.",
          facts: [{ label: "선택 시 결과", value: "자동 복구 없이 운영자 판단을 기록합니다.", status: "known" }],
          evidenceRefs: [],
        },
      ],
      actions: [{ id: "submit", label: "선택 제출", outcome: "submit", tone: "primary", requiresSelection: true }],
      selection: { min: 1, max: 1 },
      comment: { mode: "optional", label: "결정 사유", placeholder: "CLI 복구 또는 보류 판단 근거를 남겨 주세요", maxLength: 2_000 },
      approvedScope: ["operator_decision.resolve"], forbiddenScope: ["agent_substitute_submission", "auto_execution"],
      humanReview: {
        schemaVersion: "human-review-v1",
        symptom: clip(`Devin CLI(${input.report.command})가 Paperwork 실행 요구사항을 충족하지 않습니다. The Devin CLI is not ready for Paperwork.`, 240),
        decisionSubject: "Devin CLI 복구 방법과 devin_local 실행 보류 여부 결정",
        evidence: [{
          label: "Devin CLI health probe", href: `/companies/${input.companyId}/agents`, location: "server runtime CLI probe",
          description: clip(`command=${input.report.command}; version=${version}; missingFlags=${missingFlags}; affectedAgents=${affectedCount}:${affectedAgents}`, 1_000),
        }],
        interpretation: "The configured Devin CLI cannot be used safely for devin_local agents. 필요한 실행 플래그가 없거나 CLI 자체가 설치되어 있지 않습니다.",
        impact: {
          ifApproved: "선택한 복구 또는 보류 방향이 운영 결정으로 기록됩니다.",
          ifRejected: "CLI 문제는 해소되지 않은 채 남고 후속 자동 점검이 다시 카드를 확인합니다.",
          ifWrong: "잘못된 보류 결정은 devin_local 실행 중단을 길게 만들 수 있습니다.",
        },
        unresolvedFacts: [
          `command: ${input.report.command}`, `version: ${version}`, `missing flags: ${missingFlags}`,
          `affected devin_local agents (${affectedCount}): ${affectedAgents}`,
        ],
        questions: ["Devin CLI를 복구한 뒤 자동 재점검을 기다릴까요, 아니면 실행 보류를 유지할까요?"],
        recommendedNextStep: remediation,
        requiredReviewer: "human-operator",
      },
    },
    issueId: null,
    continuationMode: "none",
  };
}

async function resolvePendingOutageCard(
  db: Db,
  companyId: string,
  requestKey: string,
  resolutionNote: string,
): Promise<number> {
  const now = new Date();
  const result = {
    actionId: "auto_recovered", outcome: "submit", selectedOptionIds: ["auto_recovered"], comment: resolutionNote,
    resolutionChoice: "auto_recovered", resolutionNote,
  } as unknown as typeof operatorDecisions.$inferInsert.result;
  return db.transaction(async (tx) => {
    const updated = await tx.update(operatorDecisions).set({
      status: "resolved", result, resolvedByUserId: DEVIN_CLI_HEALTH_ACTOR, resolvedAt: now, updatedAt: now,
    }).where(and(
      eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, requestKey), eq(operatorDecisions.status, "pending"),
    )).returning({ id: operatorDecisions.id });
    if (updated.length > 0) {
      await tx.insert(activityLog).values(updated.map((row) => ({
        companyId, actorType: "user", actorId: DEVIN_CLI_HEALTH_ACTOR,
        action: "operator_decision.resolved", entityType: "operator_decision", entityId: row.id,
        details: {
          schemaVersion: 1, operatorDecisionId: row.id, requestKey,
          resolutionChoice: "auto_recovered", resolutionNote, resolvedAt: now.toISOString(),
        },
      })));
    }
    return updated.length;
  });
}

function syncError(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 240);
}

export async function syncDevinCliHealthForCompany(
  db: Db,
  companyId: string,
  opts: SyncDevinCliHealthOptions = {},
): Promise<DevinCliHealthSyncResult> {
  const requestKey = `${DEVIN_CLI_REQUEST_PREFIX}${companyId}`;
  const devinAgents = await db.select({ name: agents.name, adapterConfig: agents.adapterConfig }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.adapterType, "devin_local"), ne(agents.status, "terminated")));
  const base = { companyId, requestKey, activeAgentCount: devinAgents.length, cardsCreated: 0, cardsResolved: 0 };
  if (devinAgents.length === 0 && opts.forceCheck !== true) {
    const cardsResolved = await resolvePendingOutageCard(
      db, companyId, requestKey, "No active devin_local agents remain; the Devin CLI outage no longer applies.",
    );
    return { ...base, probed: false, readyForPaperwork: null, cardsResolved };
  }

  const command = configuredCommand(devinAgents[0]?.adapterConfig) ?? (opts.command?.trim() || "devin");
  const probe = opts.probe ?? probeDevinCliHealth;
  const probed = await probe({ command, cwd: opts.cwd, env: opts.env, timeoutMs: opts.timeoutMs });
  const report: DevinCliHealthProbeResult = {
    ...probed, command: probed.command ?? command, checkedAt: probed.checkedAt ?? new Date().toISOString(),
  };
  if (report.readyForPaperwork) {
    const cardsResolved = await resolvePendingOutageCard(
      db, companyId, requestKey,
      `Devin CLI health recovered for ${report.command} (version ${report.version ?? "unknown"}); outage auto-resolved.`,
    );
    return { ...base, probed: true, readyForPaperwork: true, cardsResolved };
  }

  const existingPending = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
    .where(and(
      eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, requestKey), eq(operatorDecisions.status, "pending"),
    )).limit(1);
  if (existingPending.length > 0) return { ...base, probed: true, readyForPaperwork: false };

  try {
    const created = await operatorDecisionWriteService(db).create(companyId, buildOutageDecisionInput({
      companyId, requestKey, report, agentNames: devinAgents.map((agent) => agent.name),
    }), { type: "user", id: DEVIN_CLI_HEALTH_ACTOR });
    return { ...base, probed: true, readyForPaperwork: false, cardsCreated: created.replayed ? 0 : 1 };
  } catch (error) {
    const raced = await db.select({ id: operatorDecisions.id }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.companyId, companyId), eq(operatorDecisions.requestKey, requestKey))).limit(1);
    return { ...base, probed: true, readyForPaperwork: false, ...(raced.length > 0 ? {} : { error: syncError(error) }) };
  }
}

export async function sweepDevinCliHealthAcrossCompanies(
  db: Db,
  opts: SyncDevinCliHealthOptions = {},
): Promise<{
  companiesChecked: number;
  results: DevinCliHealthSyncResult[];
  errors: Array<{ companyId: string; error: string }>;
}> {
  const [agentRows, decisionRows] = await Promise.all([
    db.select({ companyId: agents.companyId }).from(agents)
      .where(and(eq(agents.adapterType, "devin_local"), ne(agents.status, "terminated"))),
    db.select({ companyId: operatorDecisions.companyId }).from(operatorDecisions)
      .where(and(eq(operatorDecisions.status, "pending"), like(operatorDecisions.requestKey, `${DEVIN_CLI_REQUEST_PREFIX}%`))),
  ]);
  const companyIds = Array.from(new Set([...agentRows, ...decisionRows].map((row) => row.companyId))).sort();
  const results: DevinCliHealthSyncResult[] = [];
  const errors: Array<{ companyId: string; error: string }> = [];
  for (const companyId of companyIds) {
    try {
      results.push(await syncDevinCliHealthForCompany(db, companyId, opts));
    } catch (error) {
      errors.push({ companyId, error: syncError(error) });
    }
  }
  return { companiesChecked: companyIds.length, results, errors };
}
