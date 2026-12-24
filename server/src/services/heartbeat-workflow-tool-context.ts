import type { Db } from "@paperwork/db";
import { toolService } from "./tools/registry.js";
import { listDefaultWorkflowPluginAgentTools } from "./workflow/plugin-agent-tools.js";
import { readWorkflowValidationCompletionRequirement } from "./workflow/validation-verdict-ledger.js";
import { compactPromptFooter } from "./prompt-footer-compactor.js";
import { compactToolSchemas } from "./tool-schema-compactor.js";
import { truncateToolOutput } from "./tool-output-truncator.js";

type WorkflowStepToolContext = {
  workflowRunId: string;
  workflowId: string;
  stepId: string;
  stepName: string;
  toolNames: string[];
  toolArgs: unknown;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    adapterType: string;
    instructions?: string | null;
  }>;
  /**
   * [S6-2a rework] 이 스텝 이슈의 저장된 실행 카드가 공식 판정(verdict)을 요구하는지.
   *   완료 게이트가 쓰는 동일 리더(readWorkflowValidationCompletionRequirement, 최신 카드 1행)로
   *   계산하며 카드가 없거나 비정형이면 false다. resume/retry/comment wake 컨텍스트에는 실행
   *   카드가 없으므로 매 실행 준비마다 여기서 다시 읽는다. 런 툴 컨트랙트에만 실린다.
   */
  verdictRequired: boolean;
};

type ResolvedWorkflowToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  adapterType: string;
  enabled: boolean;
  instructions: string | null;
};

const MAX_TOOL_DESCRIPTION_CHARS = 320;
const MAX_TOOL_INSTRUCTION_CHARS = 3000;

export function compactWorkflowToolDescription(description: string): string {
  if (description.length <= MAX_TOOL_DESCRIPTION_CHARS) return description;
  return compactToolSchemas(
    [{ name: "workflow-tool", description }],
    { maxDescriptionChars: MAX_TOOL_DESCRIPTION_CHARS },
  ).tools[0]?.description ?? description;
}

export function compactWorkflowToolInstructions(instructions: string | null): string | null {
  if (!instructions || instructions.length <= MAX_TOOL_INSTRUCTION_CHARS) return instructions;
  const deduplicated = compactPromptFooter(instructions).text;
  if (deduplicated.length <= MAX_TOOL_INSTRUCTION_CHARS) return deduplicated;
  return truncateToolOutput(deduplicated, {
    maxChars: MAX_TOOL_INSTRUCTION_CHARS,
    headRatio: 0.65,
  }).text;
}

export function compactWorkflowToolDefinition(
  definition: ResolvedWorkflowToolDefinition,
): WorkflowStepToolContext["tools"][number] {
  return {
    name: definition.name,
    description: compactWorkflowToolDescription(definition.description),
    inputSchema: definition.inputSchema,
    adapterType: definition.adapterType,
    instructions: compactWorkflowToolInstructions(definition.instructions),
  };
}

/**
 * toolDefinitions.adapterConfig.instructions를 안전하게 string으로 꺼낸다.
 * adapterConfig는 jsonb object 또는 string-encoded JSON일 수 있고(codex가 daily-tech-scout
 * 수정 중 string→object 변환 이력 있음), instructions는 tool 사용 지시문(예: rawPath 파일을
 * 읽고 evidence.json을 써라). string이면 그대로, 아니면 null.
 */
function readToolInstructions(adapterConfig: unknown): string | null {
  const cfg = typeof adapterConfig === "string"
    ? (() => { try { return JSON.parse(adapterConfig); } catch { return null; } })()
    : adapterConfig;
  if (!cfg || typeof cfg !== "object") return null;
  const value = (cfg as Record<string, unknown>).instructions;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function resolveWorkflowStepToolContext(input: {
  db: Db;
  companyId: string;
  issueId: string | null;
}): Promise<WorkflowStepToolContext | null> {
  if (!input.issueId) return null;

  const { workflowService } = await import("./workflow/engine.js");
  const contract = await workflowService.getStepExecutionContractForIssue(input.db, input.issueId);
  if (!contract || contract.toolNames.length === 0) return null;

  const [coreDefinitions, pluginDefinitions] = await Promise.all([
    toolService.listDefinitions(input.db, {
      companyId: input.companyId,
    }),
    listDefaultWorkflowPluginAgentTools(input.db),
  ]);
  const definitionByName = new Map<string, ResolvedWorkflowToolDefinition>();
  for (const definition of coreDefinitions) {
    definitionByName.set(definition.name, {
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      adapterType: definition.adapterType,
      enabled: definition.enabled !== false,
      instructions: readToolInstructions(definition.adapterConfig),
    });
  }
  for (const definition of pluginDefinitions) {
    definitionByName.set(definition.name, {
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      adapterType: "plugin",
      enabled: true,
      instructions: definition.instructions,
    });
  }
  const missingToolNames = contract.toolNames.filter((toolName) => !definitionByName.has(toolName));
  const disabledToolNames = contract.toolNames.filter((toolName) => definitionByName.get(toolName)?.enabled === false);

  if (missingToolNames.length > 0 || disabledToolNames.length > 0) {
    const details = [
      missingToolNames.length > 0 ? `missing tools: ${missingToolNames.join(", ")}` : null,
      disabledToolNames.length > 0 ? `disabled tools: ${disabledToolNames.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
    throw Object.assign(
      new Error(`Workflow step "${contract.stepName}" has an invalid tool contract (${details})`),
      {
        code: "workflow_step_tool_contract_invalid",
      },
    );
  }

  // [S6-2a rework] 판정 필수 여부를 저장 카드에서 재계산한다(완료 게이트와 동일 리더).
  //   리드 실패 시 이 함수의 다른 읽기들과 같이 실행 준비가 실패한다(fail closed).
  const verdictRequired = await readWorkflowValidationCompletionRequirement(input.db, {
    id: input.issueId,
    companyId: input.companyId,
  }) === true;

  return {
    workflowRunId: contract.workflowRunId,
    workflowId: contract.workflowId,
    stepId: contract.stepId,
    stepName: contract.stepName,
    toolNames: contract.toolNames,
    toolArgs: contract.toolArgs,
    tools: contract.toolNames
      .map((toolName) => definitionByName.get(toolName))
      .filter((definition): definition is NonNullable<typeof definition> => Boolean(definition))
      .map((definition) => compactWorkflowToolDefinition(definition)),
    verdictRequired,
  };
}
