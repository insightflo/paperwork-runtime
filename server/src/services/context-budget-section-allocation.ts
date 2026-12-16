import { joinPromptSections } from "@paperwork/adapter-utils";
import { buildPaperclipEnv } from "@paperwork/adapter-utils/server-utils";
import { parseObject } from "../adapters/utils.js";
import type { ContextBudgetEstimate, ContextBudgetPreflightPolicy } from "./context-budget-preflight.js";
import { allocateContextWindow, type ContextBudgetDecision, type ContextSegment } from "./context-window-budgeter.js";
import { allocatePromptSectionBudgets, type PromptBudgetAllocationResult, type PromptSectionBudgetSpec } from "./prompt-budget-allocator.js";

export const CHARS_PER_TOKEN = 4;

export interface ContextBudgetSectionAllocation {
  budgetTokens: number;
  sectionBudgets: PromptBudgetAllocationResult;
  windowDecision: ContextBudgetDecision;
  sectionChars: Record<string, number>;
  topSection: { name: string; tokens: number } | null;
}

function deriveAllocationBudgetTokens(policy: ContextBudgetPreflightPolicy): number {
  const reserveOutputTokens = policy.reserveOutputTokens ?? 0;
  const effectiveTokenBudget = policy.maxEstimatedTokens > 0
    ? Math.max(0, policy.maxEstimatedTokens - reserveOutputTokens)
    : 0;
  const charDerivedTokens = policy.maxEstimatedChars > 0
    ? Math.ceil(policy.maxEstimatedChars / CHARS_PER_TOKEN)
    : 0;
  if (policy.maxEstimatedTokens > 0 && policy.maxEstimatedChars > 0) {
    return Math.min(effectiveTokenBudget, charDerivedTokens);
  }
  return policy.maxEstimatedTokens > 0 ? effectiveTokenBudget : charDerivedTokens;
}

export function computePreflightSectionAllocation(
  estimate: ContextBudgetEstimate,
  policy: ContextBudgetPreflightPolicy | null,
): ContextBudgetSectionAllocation | null {
  if (!policy || !policy.enabled) return null;
  const budgetTokens = deriveAllocationBudgetTokens(policy);
  if (budgetTokens <= 0) return null;

  // Same Math.ceil(chars / 4) divisor as legacy estimateTokensFromChars (sum of 4 ceilings <= total + 3).
  const sectionChars = {
    rendered_prompt: estimate.renderedPromptChars,
    instructions: estimate.instructionsChars,
    bootstrap_prompt: estimate.renderedBootstrapPromptChars,
    agent_memory: estimate.agentMemoryChars ?? 0,
    vision_delegation_brief: estimate.visionBriefChars ?? 0,
    session_handoff_and_runtime_note: estimate.sessionHandoffChars + estimate.runtimeNoteChars,
  };
  const sectionRows: ReadonlyArray<{
    name: keyof typeof sectionChars;
    chars: number;
    role: ContextSegment["role"];
    required: boolean;
    priority: number;
    weight: number;
  }> = [
    { name: "rendered_prompt", chars: sectionChars.rendered_prompt, role: "user", required: true, priority: 100, weight: 3 },
    { name: "instructions", chars: sectionChars.instructions, role: "instruction", required: true, priority: 90, weight: 4 },
    { name: "bootstrap_prompt", chars: sectionChars.bootstrap_prompt, role: "system", required: false, priority: 60, weight: 2 },
    { name: "agent_memory", chars: sectionChars.agent_memory, role: "history", required: false, priority: 55, weight: 2 },
    { name: "vision_delegation_brief", chars: sectionChars.vision_delegation_brief, role: "instruction", required: false, priority: 50, weight: 2 },
    { name: "session_handoff_and_runtime_note", chars: sectionChars.session_handoff_and_runtime_note, role: "history", required: true, priority: 40, weight: 2 },
  ];
  const sections = sectionRows.map((section) => ({
    ...section,
    tokens: Math.ceil(section.chars / CHARS_PER_TOKEN),
  }));

  const specs: PromptSectionBudgetSpec[] = sections.map((s) => ({
    name: s.name,
    minTokens: s.required && s.tokens > 0 ? 1 : 0,
    maxTokens: budgetTokens,
    weight: s.weight,
  }));
  const segments: ContextSegment[] = sections.map((s) => ({
    id: s.name,
    role: s.role,
    tokens: s.tokens,
    required: s.required,
    priority: s.priority,
  }));

  const sectionBudgets = allocatePromptSectionBudgets(budgetTokens, specs);
  const windowDecision = allocateContextWindow(segments, {
    modelMaxTokens: budgetTokens,
    reserveOutputTokens: 0,
    safetyMarginTokens: 0,
  });

  let topSection: { name: string; tokens: number } | null = null;
  for (const section of sections) {
    if (section.tokens > 0 && (!topSection || section.tokens > topSection.tokens)) {
      topSection = { name: section.name, tokens: section.tokens };
    }
  }

  return { budgetTokens, sectionBudgets, windowDecision, sectionChars, topSection };
}

export function estimateRuntimeNoteChars(input: {
  adapterType: string;
  agent: { id: string; companyId: string };
  runId: string;
  adapterConfig: Record<string, unknown>;
  context: Record<string, unknown>;
  authTokenPresent: boolean;
}) {
  const env = buildEstimatedPaperclipEnv(input);
  if (input.adapterType !== "cursor") {
    return 0;
  }

  const paperclipKeys = Object.keys(env)
    .filter((key) => key.startsWith("PAPERCLIP_"))
    .sort();
  const runtimeNote = paperclipKeys.length === 0
    ? ""
    : [
        "Paperwork runtime note:",
        `The following PAPERCLIP_* environment variables are available in this run: ${paperclipKeys.join(", ")}`,
        "Do not assume these variables are missing without checking your shell environment.",
        "",
        "",
      ].join("\n");

  return runtimeNote.length;
}

export function estimatePromptChars(input: {
  adapterType: string;
  renderedPrompt: string;
  renderedBootstrapPrompt: string;
  sessionHandoffChars: number;
  instructionsChars: number;
  instructionsSystemPromptChars: number;
  runtimeNoteChars: number;
  agentMemoryBrief?: string;
  visionBrief?: string;
}) {
  const optionalSections = [input.visionBrief ?? "", input.agentMemoryBrief ?? ""];
  if (input.adapterType === "pi_local") {
    return (
      (input.instructionsSystemPromptChars || input.renderedPrompt.length) +
      joinPromptSections([
        input.renderedBootstrapPrompt,
        input.sessionHandoffChars > 0 ? "x".repeat(input.sessionHandoffChars) : "",
        ...optionalSections,
        input.renderedPrompt,
      ]).length
    );
  }

  return joinPromptSections([
    input.instructionsChars > 0 ? "x".repeat(input.instructionsChars) : "",
    input.renderedBootstrapPrompt,
    input.sessionHandoffChars > 0 ? "x".repeat(input.sessionHandoffChars) : "",
    input.runtimeNoteChars > 0 ? "x".repeat(input.runtimeNoteChars) : "",
    ...optionalSections,
    input.renderedPrompt,
  ]).length;
}

export function buildEstimatedPaperclipEnv(input: {
  adapterType: string;
  agent: { id: string; companyId: string };
  runId: string;
  adapterConfig: Record<string, unknown>;
  context: Record<string, unknown>;
  authTokenPresent: boolean;
}) {
  const env: Record<string, string> = {
    ...buildPaperclipEnv(input.agent, { context: input.context }),
    PAPERCLIP_RUN_ID: input.runId,
  };
  const envConfig = parseObject(input.adapterConfig.env);
  const maybe = (key: string, value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) env[key] = value.trim();
  };
  maybe("PAPERCLIP_TASK_ID", input.context.taskId ?? input.context.issueId);
  maybe("PAPERCLIP_WAKE_REASON", input.context.wakeReason);
  maybe("PAPERCLIP_WAKE_COMMENT_ID", input.context.wakeCommentId ?? input.context.commentId);
  maybe("PAPERCLIP_APPROVAL_ID", input.context.approvalId);
  maybe("PAPERCLIP_APPROVAL_STATUS", input.context.approvalStatus);
  if (Array.isArray(input.context.issueIds) && input.context.issueIds.length > 0) {
    env.PAPERCLIP_LINKED_ISSUE_IDS = input.context.issueIds.filter((v): v is string => typeof v === "string").join(",");
  }
  const workspace = parseObject(input.context.paperclipWorkspace);
  const configuredCwd = typeof input.adapterConfig.cwd === "string" ? input.adapterConfig.cwd.trim() : "";
  const workspaceSource = typeof workspace.source === "string" ? workspace.source.trim() : "";
  const useConfiguredInsteadOfAgentHome = workspaceSource === "agent_home" && configuredCwd.length > 0;
  if (!useConfiguredInsteadOfAgentHome) {
    maybe("PAPERCLIP_WORKSPACE_CWD", workspace.cwd);
  }
  maybe("PAPERCLIP_WORKSPACE_SOURCE", workspace.source);
  maybe("PAPERCLIP_WORKSPACE_ID", workspace.workspaceId);
  maybe("PAPERCLIP_WORKSPACE_REPO_URL", workspace.repoUrl);
  maybe("PAPERCLIP_WORKSPACE_REPO_REF", workspace.repoRef);
  maybe("AGENT_HOME", workspace.agentHome);
  if (Array.isArray(input.context.paperclipWorkspaces) && input.context.paperclipWorkspaces.length > 0) {
    env.PAPERCLIP_WORKSPACES_JSON = JSON.stringify(input.context.paperclipWorkspaces);
  }
  for (const [key, value] of Object.entries(envConfig)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  if (input.authTokenPresent) {
    env.PAPERCLIP_API_KEY = "token";
  }
  return env;
}
