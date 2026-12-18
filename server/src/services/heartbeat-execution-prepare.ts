import path from "node:path";
import {
  buildPaperclipRuntimeBrief,
  buildThinAdapterBaseEnv,
  joinPromptSections,
  renderTemplate,
  type AdapterAgent,
  type AdapterRuntime,
  type AdapterSessionCodec,
  type PreparedAdapterExecution,
  type PreparedAdapterGuardPolicy,
} from "@paperwork/adapter-utils";
import {
  applyInstructionInjectionPolicy,
  clearInstructionInjectionDelivery,
  loadInstructionsWithInlinedReferences,
} from "@paperwork/adapter-utils/instructions";
import { asBoolean, asString, asStringArray, parseObject } from "@paperwork/adapter-utils/server-utils";
import { resolvePreparedAdapterGuardPolicy } from "./heartbeat-execution-guards.js";
import { buildHeartbeatRunMeterLine } from "./heartbeat-run-meter.js";

export const DEFAULT_HEARTBEAT_PROMPT_TEMPLATE =
  "You are agent {{agent.id}} ({{agent.name}}). Continue your Paperwork work. Follow the Paperwork heartbeat procedure exactly. For assignments, use GET /api/agents/me/inbox-lite first. Fall back only to the company issues endpoint filtered by assigneeAgentId with statuses todo,in_progress,blocked. Do not improvise alternate issue query parameters such as status=open, assigneeId, or agentId. If no assignments are returned, exit the heartbeat.";

const DEFAULT_PLANNING_RUN_DISALLOWED_TOOLS = ["WebSearch", "WebFetch", "Task"];

export interface PrepareHeartbeatAdapterExecutionInput {
  adapterType: string;
  runId: string;
  agent: AdapterAgent;
  runtime: AdapterRuntime;
  config: Record<string, unknown>;
  context: Record<string, unknown>;
  agentMemoryBrief?: string | null;
  excludedContextSectionIds?: string[];
  authToken?: string;
  sessionCodec?: AdapterSessionCodec | null;
  resumeSessionIdOverride?: string | null;
  skillsDir?: string | null;
  desiredSkills?: string[];
  guardPolicy?: PreparedAdapterGuardPolicy;
  includeVisionDelegationBrief?: boolean;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
}

/** Extract director/mission-owner planning context from workflow manifest or direct context. */
export function resolveMissionOwnerPlanningContext(context: Record<string, unknown>): Record<string, unknown> | null {
  const manifest = parseObject(context.paperclipStepInputManifest);
  const manifestInputs = parseObject(manifest.inputs);
  const manifestPlanningContext = parseObject(manifestInputs.missionOwnerPlanningContext);
  if (manifestPlanningContext.available === true) return manifestPlanningContext;

  const directPlanningContext = parseObject(context.paperclipMissionOwnerPlanningContext);
  return Object.keys(directPlanningContext).length > 0 ? directPlanningContext : null;
}

/** Return the deduplicated disallowed tool list for planning runs. */
export function resolvePlanningRunDisallowedTools(config: Record<string, unknown>): string[] {
  const configured = asStringArray(config.planningRunDisallowedTools).map((tool) => tool.trim()).filter(Boolean);
  const tools = configured.length > 0 ? configured : DEFAULT_PLANNING_RUN_DISALLOWED_TOOLS;
  return Array.from(new Set(tools));
}

/** Determine whether planning-run tool restrictions apply to this execution. */
export function shouldApplyPlanningRunToolRestrictions(input: {
  config: Record<string, unknown>;
  context: Record<string, unknown>;
}): boolean {
  return (
    asBoolean(input.config.planningRunToolRestrictions, true) === true &&
    resolveMissionOwnerPlanningContext(input.context) !== null
  );
}

/** Build the image-delegation guidance block used when text-only primary models delegate vision. */
export function buildVisionDelegationBrief(input: {
  visionCommand?: string;
  visionModel?: string;
}): string {
  const visionHelperCommand = input.visionCommand?.trim() || "$PAPERCLIP_VISION_COMMAND";
  const visionModelHint = input.visionModel?.trim() || "$PAPERCLIP_VISION_MODEL";
  return joinPromptSections([
    "Paperwork vision delegation (CRITICAL): the primary model may be text-only, so never use Read on .png, .jpg, .jpeg, .webp, or .gif paths.",
    `- Delegate image inspection to the vision helper via Bash and continue from its text result: ${visionHelperCommand} <image-path> "<specific visual question>" (model hint: ${visionModelHint}).`,
    "- If the helper is unavailable, block with a clear setup error instead of sending image input to the primary model.",
  ]);
}

/** Validate stored session params against the resolved working directory. */
export function resolveAdapterResumeSessionId(input: {
  runtime: AdapterRuntime;
  cwd: string;
  sessionCodec?: AdapterSessionCodec | null;
}): {
  resumeSessionId: string | null;
  storedSessionId: string;
  storedSessionCwd: string;
  cwdMismatch: boolean;
} {
  const deserialized = input.sessionCodec
    ? input.sessionCodec.deserialize(input.runtime.sessionParams) ?? {}
    : parseObject(input.runtime.sessionParams);
  const storedSessionId = asString(deserialized.sessionId, input.runtime.sessionId ?? "");
  const storedSessionCwd = asString(deserialized.cwd, "");
  const cwdMismatch =
    storedSessionId.length > 0 &&
    storedSessionCwd.length > 0 &&
    path.resolve(storedSessionCwd) !== path.resolve(input.cwd);
  const resumeSessionId = storedSessionId.length > 0 && !cwdMismatch ? storedSessionId : null;
  return { resumeSessionId, storedSessionId, storedSessionCwd, cwdMismatch };
}

/**
 * Assemble a complete `PreparedAdapterExecution` payload in the runtime control plane
 * before invoking `adapter.execute()`.
 */
export async function prepareHeartbeatAdapterExecution(
  input: PrepareHeartbeatAdapterExecutionInput,
): Promise<PreparedAdapterExecution> {
  const { adapterType, runId, agent, runtime, config, context, authToken, onLog } = input;
  const baseEnv = buildThinAdapterBaseEnv({ runId, agent, config, context, authToken });
  const { cwd } = baseEnv.cwdInfo;

  const sessionInfo = resolveAdapterResumeSessionId({ runtime, cwd, sessionCodec: input.sessionCodec });
  const resumeSessionId =
    input.resumeSessionIdOverride !== undefined ? input.resumeSessionIdOverride : sessionInfo.resumeSessionId;
  if (sessionInfo.cwdMismatch && sessionInfo.storedSessionId && input.resumeSessionIdOverride === undefined) {
    await onLog?.(
      "stdout",
      `[paperclip] Session "${sessionInfo.storedSessionId}" was saved for cwd "${sessionInfo.storedSessionCwd}" and will not be resumed in "${cwd}".\n`,
    );
  }

  const commandNotes: string[] = [];
  const disallowedTools = shouldApplyPlanningRunToolRestrictions({ config, context })
    ? resolvePlanningRunDisallowedTools(config)
    : [];
  if (disallowedTools.length > 0) {
    commandNotes.push(`Director/mission-owner planning run tool restriction: --disallowedTools ${disallowedTools.join(",")}`);
  }

  const rawInstructionsPath = asString(config.instructionsFilePath, "").trim();
  const resolvedInstructionsPath = rawInstructionsPath ? path.resolve(cwd, rawInstructionsPath) : "";
  const instructionsDir = rawInstructionsPath ? `${path.dirname(resolvedInstructionsPath)}/` : "";

  let instructionsContent = "";
  let effectiveInstructionsFilePath: string | null = null;
  if (resolvedInstructionsPath) {
    try {
      const loaded = applyInstructionInjectionPolicy(
        await loadInstructionsWithInlinedReferences(resolvedInstructionsPath),
        context,
      );
      instructionsContent =
        `${loaded.content}\n\n` +
        `The above agent instructions were loaded from ${resolvedInstructionsPath}. ` +
        `Resolve any relative file references from ${instructionsDir}.`;
      effectiveInstructionsFilePath = resolvedInstructionsPath;
      commandNotes.push(`Loaded agent instructions from ${resolvedInstructionsPath}`);
      await onLog?.("stdout", `[paperclip] Loaded agent instructions file: ${resolvedInstructionsPath}\n`);
      for (const includedPath of loaded.includedPaths) {
        await onLog?.("stdout", `[paperclip] Inlined referenced agent instructions file: ${includedPath}\n`);
      }
      for (const warning of loaded.warnings) {
        await onLog?.("stdout", `[paperclip] Warning: ${warning}\n`);
      }
    } catch (err) {
      clearInstructionInjectionDelivery(context);
      const reason = err instanceof Error ? err.message : String(err);
      commandNotes.push(`Instructions file ${resolvedInstructionsPath} could not be read; continuing without it.`);
      await onLog?.(
        "stdout",
        `[paperclip] Warning: could not read agent instructions file "${resolvedInstructionsPath}": ${reason}\n`,
      );
    }
  }

  const promptTemplate = asString(config.promptTemplate, DEFAULT_HEARTBEAT_PROMPT_TEMPLATE);
  const bootstrapPromptTemplate = asString(config.bootstrapPromptTemplate, "");
  const templateData = {
    agentId: agent.id,
    companyId: agent.companyId,
    runId,
    company: { id: agent.companyId },
    agent,
    run: { id: runId, source: "on_demand" },
    context,
  };

  const renderedHeartbeatPrompt = renderTemplate(promptTemplate, templateData);
  const renderedBootstrapPrompt =
    !resumeSessionId && bootstrapPromptTemplate.trim().length > 0
      ? renderTemplate(bootstrapPromptTemplate, templateData).trim()
      : "";
  const runtimeBrief = buildPaperclipRuntimeBrief(context);
  const visionBrief =
    input.includeVisionDelegationBrief ?? adapterType === "claude_local"
      ? buildVisionDelegationBrief({
          visionCommand: asString(config.visionCommand, ""),
          visionModel: asString(config.visionModel, ""),
        })
      : "";
  const systemPrompt = instructionsContent ? renderTemplate(instructionsContent, templateData) : undefined;
  const excluded = new Set(input.excludedContextSectionIds ?? []);
  const effectiveBootstrapPrompt = excluded.has("bootstrap_prompt") ? "" : renderedBootstrapPrompt;
  const effectiveVisionBrief = excluded.has("vision_delegation_brief") ? "" : visionBrief;
  const effectiveAgentMemoryBrief = excluded.has("agent_memory") ? "" : input.agentMemoryBrief;
  const effectiveRunMeterLine = excluded.has("run_meter")
    ? ""
    : buildHeartbeatRunMeterLine({ runtime, context, config, resumeSessionId });
  const prompt = joinPromptSections([
    effectiveBootstrapPrompt,
    runtimeBrief,
    effectiveVisionBrief,
    effectiveAgentMemoryBrief,
    effectiveRunMeterLine,
    renderedHeartbeatPrompt,
  ]);
  const promptMetrics: Record<string, number> = {
    promptChars: prompt.length,
    bootstrapPromptChars: effectiveBootstrapPrompt.length,
    sessionHandoffChars: runtimeBrief.length,
    heartbeatPromptChars: renderedHeartbeatPrompt.length,
    ...(systemPrompt !== undefined ? { systemPromptChars: systemPrompt.length } : {}),
    ...(effectiveVisionBrief ? { visionDelegationPromptChars: effectiveVisionBrief.length } : {}),
    ...(effectiveRunMeterLine ? { runMeterChars: effectiveRunMeterLine.length } : {}),
  };

  const guardPolicy = input.guardPolicy ?? resolvePreparedAdapterGuardPolicy({ adapterType, config });

  return {
    cwd,
    env: baseEnv.runtimeEnv,
    redactedEnv: baseEnv.redactedEnv,
    prompt,
    systemPrompt,
    instructionsFilePath: effectiveInstructionsFilePath,
    disallowedTools: disallowedTools.length > 0 ? disallowedTools : undefined,
    skillsDir: input.skillsDir ?? null,
    desiredSkills: input.desiredSkills,
    promptMetrics,
    commandNotes,
    resumeSessionId,
    guardPolicy,
  };
}
