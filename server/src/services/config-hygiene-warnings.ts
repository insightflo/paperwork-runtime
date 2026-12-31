/**
 * Config hygiene pre-flight warnings — universal, non-breaking advisories computed
 * when a workflow definition or agent config is saved. They never reject a write;
 * callers surface them via logger.warn and the CONFIG_HYGIENE_WARNINGS_HEADER
 * response header so existing JSON response contracts stay untouched.
 *
 * Rationale (Oracle A1 2026-11-22 incident): thinking/effort "max" on routine roles
 * burned ~90k output tokens / ~18.5min per step; 7-8 serial LLM step chains set a
 * 30+min latency floor for every run.
 */

import { isQaLikeStep } from "./workflow-step-role.js";

export const MAX_RECOMMENDED_SERIAL_LLM_DEPTH = 5;
export const CONFIG_HYGIENE_WARNINGS_HEADER = "X-Paperwork-Config-Warnings";
export const LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER = "X-Paperclip-Config-Warnings";

export interface ConfigHygieneWarning {
  code: string;
  severity: "warn";
  message: string;
}

/**
 * Node rejects header values outside printable ASCII with ERR_INVALID_CHAR, and
 * the serial-depth message legitimately contains an em dash (U+2014) — escaping
 * every non-ASCII code unit as \uXXXX keeps the header byte-safe while JSON.parse
 * restores the exact message.
 */
function escapeNonAsciiCodeUnits(value: string): string {
  return value.replace(/[^\x00-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function setConfigHygieneWarningsHeader(
  res: { setHeader: (name: string, value: string) => unknown },
  warnings: readonly ConfigHygieneWarning[],
): void {
  const serialized = escapeNonAsciiCodeUnits(JSON.stringify(warnings));
  res.setHeader(CONFIG_HYGIENE_WARNINGS_HEADER, serialized);
  res.setHeader(LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER, serialized);
}

/** Steps that are not LLM invocations: tool steps and native control nodes. */
const NON_LLM_STEP_TYPES = new Set(["if", "complete"]);

/**
 * Control-only step types for the QA-presence check: they perform no work of their
 * own, so a definition made only of them has no work step to quality-check.
 * Deliberately independent from NON_LLM_STEP_TYPES (serial-depth semantics).
 */
const NON_WORK_STEP_TYPES = new Set(["if", "complete", "human_wait"]);

/** A work step: a record with a non-empty string id that is not a control node. */
function isWorkStep(step: Record<string, unknown>): boolean {
  if (typeof step.id !== "string" || step.id.length === 0) return false;
  return !(typeof step.type === "string" && NON_WORK_STEP_TYPES.has(step.type));
}

/** Roles allowed a higher reasoning ceiling; exempt from the "max" warning. */
const HIGH_REASONING_ROLES = new Set(["ceo", "qa"]);
/** Non-engineering roles that should pin an explicit low effort on commandcode_local. */
const COMMANDCODE_LIGHT_ROLES = new Set(["pm", "researcher", "general"]);

function isStepRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLlmStep(step: Record<string, unknown>): boolean {
  if (step.toolName) return false;
  return !(typeof step.type === "string" && NON_LLM_STEP_TYPES.has(step.type));
}

function predecessorStepIds(step: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0) ids.push(value);
  };
  if (Array.isArray(step.dependencies)) step.dependencies.forEach(push);
  if (Array.isArray(step.dependsOn)) step.dependsOn.forEach(push);
  if (Array.isArray(step.conditionalDependencies)) {
    for (const edge of step.conditionalDependencies) {
      if (isStepRecord(edge)) push(edge.stepId);
    }
  }
  return ids;
}

/**
 * Longest ancestor chain measured in LLM steps. Tool/if/complete steps add 0 but
 * do not break the chain — LLM calls separated by cheap tool steps still execute
 * serially and set the latency floor. Cycles (annotated back-edges) are cut.
 */
export function collectWorkflowAuthoringWarnings(steps: unknown[]): ConfigHygieneWarning[] {
  if (!Array.isArray(steps)) return [];
  const records = steps.filter(isStepRecord);
  const byId = new Map<string, Record<string, unknown>>();
  for (const step of records) {
    if (typeof step.id === "string" && step.id.length > 0) byId.set(step.id, step);
  }

  const memo = new Map<Record<string, unknown>, number>();
  const visiting = new Set<Record<string, unknown>>();
  const depthOf = (step: Record<string, unknown>): number => {
    const cached = memo.get(step);
    if (cached !== undefined) return cached;
    if (visiting.has(step)) return 0;
    visiting.add(step);
    let deepest = 0;
    for (const predId of predecessorStepIds(step)) {
      const pred = byId.get(predId);
      if (pred) deepest = Math.max(deepest, depthOf(pred));
    }
    visiting.delete(step);
    const depth = deepest + (isLlmStep(step) ? 1 : 0);
    memo.set(step, depth);
    return depth;
  };

  let maxLlmDepth = 0;
  for (const step of records) maxLlmDepth = Math.max(maxLlmDepth, depthOf(step));

  const warnings: ConfigHygieneWarning[] = [];
  if (maxLlmDepth > MAX_RECOMMENDED_SERIAL_LLM_DEPTH) {
    warnings.push({
      code: "workflow_serial_llm_depth_high",
      severity: "warn",
      message: `Workflow chains ${maxLlmDepth} serial LLM steps (recommended <= ${MAX_RECOMMENDED_SERIAL_LLM_DEPTH}); long serial LLM chains set a high per-run latency floor — split, parallelize, or move work into tool steps.`,
    });
  }

  // CEO structure expects every mission to include a QA step (agent or mechanical).
  // Advisory only: never rejects the save. isQaLikeStep is the single QA recognizer.
  const hasWorkStep = records.some(isWorkStep);
  if (hasWorkStep && !records.some((step) => isQaLikeStep(step))) {
    warnings.push({
      code: "workflow_missing_qa_step",
      severity: "warn",
      message: "Workflow has work steps but no QA step; add an agent QA step (qaType, or type qa/validation/validator) or a mechanical QA tool step with a qaType.",
    });
  }

  return warnings;
}

export function collectAgentConfigHygieneWarnings(input: {
  role?: string | null;
  adapterType?: string | null;
  adapterConfig?: Record<string, unknown> | null;
}): ConfigHygieneWarning[] {
  const warnings: ConfigHygieneWarning[] = [];
  const role = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
  const config = input.adapterConfig ?? {};
  const normalizeLevel = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  const thinking = normalizeLevel(config.thinking);
  const effort = normalizeLevel(config.effort);

  if (!HIGH_REASONING_ROLES.has(role) && (thinking === "max" || effort === "max")) {
    warnings.push({
      code: "agent_excessive_thinking",
      severity: "warn",
      message: `Agent role '${input.role ?? "unknown"}' sets thinking/effort 'max' (measured ~90k output tokens / ~18.5min per step); recommended 'low' ('medium' is the ceiling for ceo/qa roles).`,
    });
  }

  if (
    input.adapterType === "commandcode_local" &&
    effort === undefined &&
    COMMANDCODE_LIGHT_ROLES.has(role)
  ) {
    warnings.push({
      code: "agent_unset_commandcode_effort",
      severity: "warn",
      message: `commandcode_local agent role '${role}' leaves adapterConfig.effort unset; set effort: "low" explicitly so routine work does not default to high-effort runs.`,
    });
  }

  return warnings;
}

/** [S6-2b] A1 live steps_json carries passthrough `requiredCompanySkills: string[]` next to
 * `agentId`; skill keys can be bare slugs ("report-for-beginners") or canonical prefixed keys
 * ("company/report-for-beginners"), so both sides are matched by exact key or last path segment. */
const EMPTY_ATTACHED_SKILLS: ReadonlySet<string> = new Set();

function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase();
}

function lastSkillSegment(key: string): string {
  const parts = key.split("/");
  return parts[parts.length - 1] ?? key;
}

/** Exact key OR canonical last path segment, on either side: a bare required slug
 * ("report-for-beginners") matches an attached prefixed key ("company/report-for-beginners")
 * and vice versa — prevents false positives on A1 slugs vs canonical keys. */
function requiredSkillAttached(
  needle: string,
  lastSegment: string,
  attached: ReadonlySet<string>,
): boolean {
  if (attached.has(needle)) return true;
  if (lastSegment !== needle && attached.has(lastSegment)) return true;
  for (const key of attached) {
    const attachedLast = lastSkillSegment(key);
    if (attachedLast === needle || (lastSegment !== needle && attachedLast === lastSegment)) {
      return true;
    }
  }
  return false;
}

/** Non-breaking advisory for steps whose requiredCompanySkills are not attached to the
 * step's agent. Pure: callers pass the attached-skill map; unknown agents count as empty. */
export function collectMissingRequiredSkillWarnings(
  steps: unknown[],
  attachedByAgentId: ReadonlyMap<string, ReadonlySet<string>>,
): ConfigHygieneWarning[] {
  if (!Array.isArray(steps)) return [];
  const warnings: ConfigHygieneWarning[] = [];
  for (const step of steps) {
    if (typeof step !== "object" || step === null || Array.isArray(step)) continue;
    const record = step as Record<string, unknown>;
    const stepId = typeof record.id === "string" ? record.id : "";
    const agentId = typeof record.agentId === "string" ? record.agentId.trim() : "";
    if (!agentId || !Array.isArray(record.requiredCompanySkills)) continue;
    const required = record.requiredCompanySkills.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
    );
    if (required.length === 0) continue;
    const attached = attachedByAgentId.get(agentId) ?? EMPTY_ATTACHED_SKILLS;
    const seen = new Set<string>();
    const missing: string[] = [];
    for (const entry of required) {
      const needle = normalizeSkillKey(entry);
      if (!needle || seen.has(needle)) continue;
      seen.add(needle);
      if (!requiredSkillAttached(needle, lastSkillSegment(needle), attached)) {
        missing.push(entry.trim());
      }
    }
    if (missing.length > 0) {
      warnings.push({
        code: "missing_required_company_skill",
        severity: "warn",
        message: `Step '${stepId}' requires company skill(s) [${missing.join(", ")}] not attached to agent '${agentId}'.`,
      });
    }
  }
  return warnings;
}
