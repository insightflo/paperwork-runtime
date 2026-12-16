import fs from "node:fs/promises";
import path from "node:path";
import { buildPaperclipRuntimeBrief, renderTemplate } from "@paperwork/adapter-utils";
import { asBoolean, asNumber, parseObject } from "../adapters/utils.js";
import {
  CHARS_PER_TOKEN,
  computePreflightSectionAllocation,
  estimatePromptChars,
  estimateRuntimeNoteChars,
  type ContextBudgetSectionAllocation,
} from "./context-budget-section-allocation.js";

export type { ContextBudgetSectionAllocation };

export interface ContextBudgetPreflightPolicy {
  enabled: boolean;
  maxEstimatedChars: number;
  maxEstimatedTokens: number;
  reserveOutputTokens?: number;
}

export interface ContextBudgetEstimate {
  promptTemplateChars: number;
  bootstrapPromptChars: number;
  renderedPromptChars: number;
  renderedBootstrapPromptChars: number;
  instructionsChars: number;
  sessionHandoffChars: number;
  runtimeNoteChars: number;
  agentMemoryChars?: number;
  visionBriefChars?: number;
  estimatedChars: number;
  estimatedTokens: number;
}

export interface ContextBudgetPreflightResult {
  blocked: boolean;
  policy: ContextBudgetPreflightPolicy | null;
  estimate: ContextBudgetEstimate;
  reason: string | null;
  excludedSectionIds: string[];
  allocation?: ContextBudgetSectionAllocation | null;
}

const DEFAULT_HEARTBEAT_PROMPT =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperwork work. Follow the Paperwork heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. Never claim work by PATCHing an issue to in_progress; only POST /api/issues/{issueId}/checkout may move work into in_progress. Do not invent alternate completion routes; use PATCH /api/issues/{issueId} for done/blocked updates and POST /api/issues/{issueId}/release only to give work back. If no assignments are returned, exit the heartbeat.";

const OPTIONAL_SECTION_DROP_ORDER = ["vision_delegation_brief", "agent_memory", "bootstrap_prompt"] as const;
type OptionalSectionDropId = (typeof OPTIONAL_SECTION_DROP_ORDER)[number];

export function parseContextBudgetPreflightPolicy(runtimeConfig: unknown): ContextBudgetPreflightPolicy | null {
  const runtime = parseObject(runtimeConfig);
  const heartbeat = parseObject(runtime.heartbeat);
  const raw = parseObject(heartbeat.contextBudgetPreflight);
  if (Object.keys(raw).length === 0) return null;

  const enabled = asBoolean(raw.enabled, true);
  const maxEstimatedChars = Math.max(0, Math.floor(asNumber(raw.maxEstimatedChars, 0)));
  const maxEstimatedTokens = Math.max(0, Math.floor(asNumber(raw.maxEstimatedTokens, 0)));
  const reserveOutputTokens = Math.max(0, Math.floor(asNumber(raw.reserveOutputTokens, 0)));

  if (!enabled) {
    return {
      enabled: false,
      maxEstimatedChars,
      maxEstimatedTokens,
      reserveOutputTokens,
    };
  }

  if (maxEstimatedChars <= 0 && maxEstimatedTokens <= 0) {
    return null;
  }

  return {
    enabled,
    maxEstimatedChars,
    maxEstimatedTokens,
    reserveOutputTokens,
  };
}

function estimateTokensFromChars(chars: number) {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

export async function evaluateContextBudgetPreflight(input: {
  runtimeConfig: unknown;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
  agent: Record<string, unknown> & { id: string; companyId: string; name?: string | null };
  runId: string;
  context: Record<string, unknown>;
  hasResumableSession: boolean;
  cwd: string;
  authTokenPresent?: boolean;
  agentMemoryBrief?: string | null;
  visionBrief?: string | null;
}): Promise<ContextBudgetPreflightResult> {
  const policy = parseContextBudgetPreflightPolicy(input.runtimeConfig);
  const promptTemplate = String(input.adapterConfig.promptTemplate ?? DEFAULT_HEARTBEAT_PROMPT).trim() || DEFAULT_HEARTBEAT_PROMPT;
  const bootstrapPromptTemplate = String(input.adapterConfig.bootstrapPromptTemplate ?? "").trim();
  const templateData = {
    agentId: input.agent.id,
    companyId: input.agent.companyId,
    runId: input.runId,
    company: { id: input.agent.companyId },
    agent: input.agent,
    run: {
      id: input.runId,
      source: "on_demand",
    },
    context: input.context,
  } satisfies Record<string, unknown>;
  const renderedPrompt = renderTemplate(promptTemplate, templateData);
  const renderedPiDefaultPrompt = renderTemplate(DEFAULT_HEARTBEAT_PROMPT, templateData);
  const renderedBootstrapPrompt = input.hasResumableSession
    ? ""
    : bootstrapPromptTemplate.length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const instructions = await readInstructionsPayload({
    adapterType: input.adapterType,
    context: input.context,
    instructionsFilePath:
      typeof input.adapterConfig.instructionsFilePath === "string"
        ? input.adapterConfig.instructionsFilePath
        : null,
    cwd: input.cwd,
    piSystemPromptChars: renderedPiDefaultPrompt.length,
  });
  const agentMemoryBrief = typeof input.agentMemoryBrief === "string" ? input.agentMemoryBrief.trim() : "";
  const visionBrief = typeof input.visionBrief === "string" ? input.visionBrief.trim() : "";
  const runtimeBrief = buildPaperclipRuntimeBrief(input.context);
  const sessionHandoffChars = runtimeBrief.length;
  const promptTemplateChars = promptTemplate.length;
  const bootstrapPromptChars = input.hasResumableSession ? 0 : bootstrapPromptTemplate.length;
  const runtimeNoteChars = estimateRuntimeNoteChars({
    adapterType: input.adapterType,
    agent: input.agent,
    runId: input.runId,
    adapterConfig: input.adapterConfig,
    context: input.context,
    authTokenPresent: input.authTokenPresent ?? false,
  });
  const estimatedChars = estimatePromptChars({
    adapterType: input.adapterType,
    renderedPrompt,
    renderedBootstrapPrompt,
    sessionHandoffChars,
    instructionsChars: instructions.estimatedChars,
    instructionsSystemPromptChars: instructions.systemPromptChars,
    runtimeNoteChars,
    agentMemoryBrief,
    visionBrief,
  });
  const estimatedTokens = estimateTokensFromChars(estimatedChars);
  const estimate: ContextBudgetEstimate = {
    promptTemplateChars,
    bootstrapPromptChars,
    renderedPromptChars: renderedPrompt.length,
    renderedBootstrapPromptChars: renderedBootstrapPrompt.length,
    instructionsChars: instructions.estimatedChars,
    sessionHandoffChars,
    runtimeNoteChars,
    agentMemoryChars: agentMemoryBrief.length,
    visionBriefChars: visionBrief.length,
    estimatedChars,
    estimatedTokens,
  };

  if (!policy || !policy.enabled) {
    return { blocked: false, policy, estimate, reason: null, excludedSectionIds: [], allocation: null };
  }

  const allocation = computePreflightSectionAllocation(estimate, policy);
  const topSectionSuffix = allocation?.topSection
    ? ` (top section: ${allocation.topSection.name}=${allocation.topSection.tokens} tok)`
    : "";
  const reserveOutputTokens = policy.reserveOutputTokens ?? 0;
  const hasTokenLimit = policy.maxEstimatedTokens > 0;
  const effectiveTokenLimit = hasTokenLimit
    ? Math.max(0, policy.maxEstimatedTokens - reserveOutputTokens)
    : Number.POSITIVE_INFINITY;
  const exceedsChars = policy.maxEstimatedChars > 0 && estimatedChars > policy.maxEstimatedChars;
  const exceedsTokens = hasTokenLimit && estimatedTokens > effectiveTokenLimit;

  if (exceedsChars || exceedsTokens) {
    const reason = exceedsChars
      ? `Estimated prompt context ${estimatedChars} chars exceeds budget ${policy.maxEstimatedChars} chars${topSectionSuffix}`
      : reserveOutputTokens > 0
        ? `Estimated prompt context ${estimatedTokens} tokens exceeds budget ${effectiveTokenLimit} tokens after reserving output tokens${topSectionSuffix}`
        : `Estimated prompt context ${estimatedTokens} tokens exceeds budget ${policy.maxEstimatedTokens} tokens${topSectionSuffix}`;
    const optionalChars: Record<OptionalSectionDropId, number> = {
      vision_delegation_brief: visionBrief.length,
      agent_memory: agentMemoryBrief.length,
      bootstrap_prompt: renderedBootstrapPrompt.length,
    };
    const nonEmptyOptionalIds = OPTIONAL_SECTION_DROP_ORDER.filter((sectionId) => optionalChars[sectionId] > 0);
    const dropped = new Set<OptionalSectionDropId>();
    for (const sectionId of allocation?.windowDecision.excludedIds ?? []) {
      if ((nonEmptyOptionalIds as readonly string[]).includes(sectionId)) {
        dropped.add(sectionId as OptionalSectionDropId);
      }
    }
    const estimateCharsWithDrops = () => estimatePromptChars({
      adapterType: input.adapterType,
      renderedPrompt,
      renderedBootstrapPrompt: dropped.has("bootstrap_prompt") ? "" : renderedBootstrapPrompt,
      sessionHandoffChars,
      instructionsChars: instructions.estimatedChars,
      instructionsSystemPromptChars: instructions.systemPromptChars,
      runtimeNoteChars,
      agentMemoryBrief: dropped.has("agent_memory") ? "" : agentMemoryBrief,
      visionBrief: dropped.has("vision_delegation_brief") ? "" : visionBrief,
    });
    const fitsBudget = (chars: number) => {
      const tokens = Math.ceil(chars / CHARS_PER_TOKEN);
      return (!policy.maxEstimatedChars || chars <= policy.maxEstimatedChars)
        && (!hasTokenLimit || tokens <= effectiveTokenLimit);
    };
    let effectiveChars = estimateCharsWithDrops();
    if (!fitsBudget(effectiveChars)) {
      for (const sectionId of nonEmptyOptionalIds) {
        if (dropped.has(sectionId)) continue;
        dropped.add(sectionId);
        effectiveChars = estimateCharsWithDrops();
        if (fitsBudget(effectiveChars)) break;
      }
    }
    if (dropped.size > 0 && fitsBudget(effectiveChars)) {
      return { blocked: false, policy, estimate, reason: null, excludedSectionIds: Array.from(dropped), allocation };
    }
    return { blocked: true, policy, estimate, reason, excludedSectionIds: [], allocation };
  }

  return { blocked: false, policy, estimate, reason: null, excludedSectionIds: [], allocation };
}

async function readInstructionsPayload(input: {
  adapterType: string;
  context: Record<string, unknown>;
  instructionsFilePath: string | null;
  cwd: string;
  piSystemPromptChars: number;
}) {
  const trimmed = input.instructionsFilePath?.trim() ?? "";
  if (!trimmed) return { estimatedChars: 0, systemPromptChars: 0 };
  const resolvedPath = path.isAbsolute(trimmed) ? trimmed : path.resolve(input.cwd, trimmed);
  const injection = parseObject(input.context.paperclipInstructionInjection);
  if (injection.mode === "compact") {
    const contentHash = typeof injection.contentHash === "string" ? injection.contentHash : "unknown";
    const compactChars = [
      "Agent Instructions Reference",
      resolvedPath,
      contentHash,
      "Read referenced instructions on demand when needed.",
    ].join("\n").length;
    return {
      estimatedChars: compactChars,
      systemPromptChars: input.adapterType === "claude_local" || input.adapterType === "pi_local"
        ? compactChars + (input.adapterType === "pi_local" ? input.piSystemPromptChars : 0)
        : 0,
    };
  }
  try {
    const content = await fs.readFile(resolvedPath, "utf8");
    const dir = `${path.dirname(resolvedPath)}/`;
    const wrapped =
      `${content}\n\n` +
      `The above agent instructions were loaded from ${resolvedPath}. ` +
      `Resolve any relative file references from ${dir}.\n\n`;

    if (input.adapterType === "claude_local") {
      return { estimatedChars: wrapped.length, systemPromptChars: wrapped.length };
    }

    if (input.adapterType === "pi_local") {
      return {
        estimatedChars: wrapped.length,
        systemPromptChars: wrapped.length + input.piSystemPromptChars,
      };
    }

    return { estimatedChars: wrapped.length, systemPromptChars: 0 };
  } catch {
    return { estimatedChars: 0, systemPromptChars: 0 };
  }
}
