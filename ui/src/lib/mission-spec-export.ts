import type { MissionDetailItem, MissionPlanRuntimeSummary, MissionStatus, MissionWorkflowRun } from "../api/missions";

export interface MissionSpecExportInput {
  id: string;
  title: string;
  status: MissionStatus | string;
  description?: string | null;
  ownerAgentId?: string | null;
  ownerAgentName?: string | null;
  project?: { id?: string; name: string; color?: string | null } | null;
  createdAt?: Date | string | null;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  activeMissionPlan?: MissionPlanRuntimeSummary | null;
}

const YAML_RESERVED = /^(true|false|null|~|yes|no|on|off)$/i;
const YAML_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$|^0[xXoObB][0-9a-fA-F_]+$/;
const YAML_UNSAFE = /[\u0000-\u001f\u007f:#\[\]{},&*!|>'"%@`?\\]|^\s|\s$|^[-?](?:\s|$)/;

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const inlineMd = (v: string): string => v.replace(/\r\n?|\n/g, " ").trim();
const toIso = (v?: Date | string | null): string | null =>
  !v ? null : typeof v === "string" ? (v.trim() || null) : Number.isFinite(v.getTime()) ? v.toISOString() : null;

export function escapeYamlScalar(value: string): string {
  return value.length === 0 || YAML_RESERVED.test(value) || YAML_NUMBER.test(value) || YAML_UNSAFE.test(value)
    ? JSON.stringify(value)
    : value;
}

function appendYamlText(lines: string[], key: string, raw: string | null, indent = ""): void {
  if (raw === null) { lines.push(`${indent}${key}: null`); return; }
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (normalized.includes("\n") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) {
    const first = normalized.split("\n").find((line) => line.length > 0) ?? "";
    lines.push(`${indent}${key}: ${/^\s/.test(first) ? "|2-" : "|-"}`);
    for (const line of normalized.split("\n")) lines.push(line.length > 0 ? `${indent}  ${line}` : "");
    return;
  }
  lines.push(`${indent}${key}: ${escapeYamlScalar(normalized)}`);
}

function extractMissionSummary(mission: MissionSpecExportInput | MissionDetailItem) {
  const plan = mission.activeMissionPlan ?? null;
  const rawRefs = plan?.refs && typeof plan.refs === "object" && !Array.isArray(plan.refs) ? plan.refs.ruleRefs : null;
  const modes = plan?.ruleModes ?? [];
  const rules = Array.isArray(rawRefs) && rawRefs.length > 0
    ? rawRefs.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null && !Array.isArray(r)).map((r, i) => ({
        name: nonEmpty(r.name) ?? nonEmpty(r.title) ?? nonEmpty(r.key) ?? nonEmpty(r.id) ?? `Rule ${i + 1}`,
        mode: nonEmpty(r.mode) ?? nonEmpty(modes[i]),
      }))
    : (plan?.ruleNames ?? []).map((name, i) => ({ name: name.trim(), mode: nonEmpty(modes[i]) })).filter((e) => e.name.length > 0);
  const objective = nonEmpty(plan?.missionGoal) ?? nonEmpty(mission.description);
  const description = nonEmpty(mission.description);
  const openInputs = (plan?.openRequiredInputs ?? []).map((v) => v.trim()).filter(Boolean);
  const planSteps = (plan?.stepSummary ?? []).map((v) => v.trim()).filter(Boolean);
  return { plan, objective, description, rules, openInputs, planSteps };
}

export function pickActiveWorkflowRun(runs?: readonly MissionWorkflowRun[] | null): MissionWorkflowRun | null {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  return runs.find((r) => r.status === "running") ?? runs.find((r) => r.status === "pending") ?? runs[0] ?? null;
}

export function formatMissionSpecYaml(
  mission: MissionSpecExportInput | MissionDetailItem,
  activeRun?: MissionWorkflowRun | null,
): string {
  const { plan, objective, description, rules, openInputs, planSteps } = extractMissionSummary(mission);
  const lines: string[] = [
    "formatVersion: 1",
    `id: ${escapeYamlScalar(mission.id)}`,
    `title: ${escapeYamlScalar(mission.title)}`,
    `status: ${escapeYamlScalar(String(mission.status))}`,
  ];
  appendYamlText(lines, "objective", objective);
  if (description && description !== objective) appendYamlText(lines, "description", description);

  lines.push("owner:", `  agentId: ${mission.ownerAgentId ? escapeYamlScalar(mission.ownerAgentId) : "null"}`);
  if (nonEmpty(mission.ownerAgentName)) lines.push(`  name: ${escapeYamlScalar(mission.ownerAgentName!.trim())}`);
  if (nonEmpty(mission.project?.name)) lines.push(`project: ${escapeYamlScalar(mission.project!.name.trim())}`);

  const timestamps = [["createdAt", toIso(mission.createdAt)], ["startedAt", toIso(mission.startedAt)], ["completedAt", toIso(mission.completedAt)]] as const;
  if (timestamps.some(([, v]) => v !== null)) {
    lines.push("timestamps:", ...timestamps.filter(([, v]) => v).map(([k, v]) => `  ${k}: ${escapeYamlScalar(v!)}`));
  }

  if (activeRun) {
    const p = activeRun.progress;
    lines.push(
      "workflow:",
      `  runId: ${escapeYamlScalar(activeRun.id)}`,
      `  workflowId: ${escapeYamlScalar(activeRun.workflowId)}`,
      ...(nonEmpty(activeRun.workflowName) ? [`  name: ${escapeYamlScalar(activeRun.workflowName!.trim())}`] : []),
      `  status: ${escapeYamlScalar(activeRun.status)}`,
      `  triggeredBy: ${escapeYamlScalar(activeRun.triggeredBy)}`,
      `  progress: { total: ${p.totalSteps}, completed: ${p.completedSteps}, running: ${p.runningSteps}, failed: ${p.failedSteps}, pending: ${p.pendingSteps}, skipped: ${p.skippedSteps} }`,
      ...(activeRun.steps.length > 0 ? ["  steps:", ...activeRun.steps.flatMap((s) => [`    - id: ${escapeYamlScalar(s.stepId)}`, `      name: ${escapeYamlScalar(s.name)}`, `      status: ${escapeYamlScalar(s.status)}`])] : []),
    );
  } else {
    lines.push("workflow: null");
  }

  if (plan?.available || rules.length > 0) {
    lines.push(
      "rules:",
      ...(plan?.revision != null ? [`  planRevision: ${plan.revision}`] : []),
      ...(nonEmpty(plan?.status) ? [`  planStatus: ${escapeYamlScalar(plan!.status!.trim())}`] : []),
      ...(rules.length > 0 ? ["  applied:", ...rules.flatMap((r) => [`    - name: ${escapeYamlScalar(r.name)}`, ...(r.mode ? [`      mode: ${escapeYamlScalar(r.mode)}`] : [])])] : ["  applied: []"]),
      ...(openInputs.length > 0 ? ["  openRequiredInputs:", ...openInputs.map((v) => `    - ${escapeYamlScalar(v)}`)] : []),
      ...(planSteps.length > 0 ? ["  planSteps:", ...planSteps.map((v) => `    - ${escapeYamlScalar(v)}`)] : []),
    );
  } else {
    lines.push("rules: []");
  }
  return `${lines.join("\n")}\n`;
}

export function formatMissionBriefMarkdown(
  mission: MissionSpecExportInput | MissionDetailItem,
  activeRun?: MissionWorkflowRun | null,
): string {
  const { plan, objective, description, rules, openInputs } = extractMissionSummary(mission);
  const owner = nonEmpty(mission.ownerAgentName) ? `${inlineMd(mission.ownerAgentName!)} (${mission.ownerAgentId ?? "unknown"})` : (mission.ownerAgentId ?? "—");
  const sections: string[] = [
    `# ${inlineMd(mission.title) || "Untitled Mission"}`,
    [`- **ID**: \`${inlineMd(mission.id)}\``, `- **Status**: ${inlineMd(String(mission.status))}`, `- **Owner**: ${owner}`, ...(nonEmpty(mission.project?.name) ? [`- **Project**: ${inlineMd(mission.project!.name)}`] : [])].join("\n"),
  ];
  if (objective) sections.push(`## Objective\n\n${objective}`);
  if (description && description !== objective) sections.push(`## Description\n\n${description}`);
  if (activeRun) {
    sections.push([
      "## Active Workflow", "",
      `- **Workflow**: ${inlineMd(activeRun.workflowName ?? activeRun.workflowId)} (\`${activeRun.id}\`)`,
      `- **Status**: ${activeRun.status} (${activeRun.progress.completedSteps}/${activeRun.progress.totalSteps} completed)`,
      ...activeRun.steps.map((s) => `- [${s.status}] ${inlineMd(s.name)} (\`${s.stepId}\`)`),
    ].join("\n"));
  }
  if (plan?.available || rules.length > 0) {
    sections.push([
      "## Execution Rules", "",
      ...(plan?.revision != null ? [`- **Plan Revision**: ${plan.revision} (${plan.status ?? "active"})`] : []),
      ...(rules.length > 0 ? rules.map((r) => `- ${inlineMd(r.name)}${r.mode ? ` (${inlineMd(r.mode)})` : ""}`) : ["- No applied rules attached."]),
      ...(openInputs.length > 0 ? [`- **Open Required Inputs**: ${openInputs.map(inlineMd).join(", ")}`] : []),
    ].join("\n"));
  }
  return `${sections.join("\n\n")}\n`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback below */ }
  }
  if (typeof document === "undefined" || typeof document.execCommand !== "function" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText = "position:fixed;opacity:0;pointer-events:none;";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return Boolean(document.execCommand("copy"));
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}
