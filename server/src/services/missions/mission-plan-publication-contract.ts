import { artifactContractSchema, type ArtifactContract } from "@paperclipai/shared";
import { toolDefinitions, type Db } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { buildDependencyIndex, unitDependsOn } from "./mission-plan-unit-dependencies.js";

/** The caller resolves tools in the owning company. Unit prose never grants roles. */
export type PlanningArtifactTool = { name: string; adapterConfig: Record<string, unknown>; enabled?: boolean };
export function selectedUnitToolNames(unit: { toolName?: unknown; toolNames?: unknown; tools?: unknown }): string[] {
  return [...new Set([unit.toolName, ...(Array.isArray(unit.toolNames) ? unit.toolNames : []),
    ...(Array.isArray(unit.tools) ? unit.tools : [])].filter((name): name is string => typeof name === "string" && !!name.trim()).map(name => name.trim()))];
}
export function selectedArtifactContracts(unit: { toolName?: unknown; toolNames?: unknown; tools?: unknown }, tools: readonly PlanningArtifactTool[]): ArtifactContract[] {
  const names = selectedUnitToolNames(unit);
  return tools.flatMap(tool => {
    if (tool.enabled === false || !names.includes(tool.name)) return [];
    const parsed = artifactContractSchema.safeParse(tool.adapterConfig.artifactContract);
    return parsed.success ? [parsed.data] : [];
  });
}
export function hasPlanArtifactRole(unit: { toolName?: unknown; toolNames?: unknown; tools?: unknown }, tools: readonly PlanningArtifactTool[], role: ArtifactContract["role"]): boolean {
  return selectedArtifactContracts(unit, tools).some(contract => contract.role === role);
}
export async function listCompanyPlanningArtifactTools(db: Db, companyId: string): Promise<PlanningArtifactTool[]> {
  return db.select({ name: toolDefinitions.name, adapterConfig: toolDefinitions.adapterConfig })
    .from(toolDefinitions).where(and(eq(toolDefinitions.companyId, companyId), eq(toolDefinitions.enabled, true)));
}
export function consumesPublicationResult(unit: { toolArgs?: unknown; toolName?: unknown; toolNames?: unknown; tools?: unknown }, publisher: { id?: unknown }, tools: readonly PlanningArtifactTool[]): boolean {
  if (typeof publisher.id !== "string" || !publisher.id.trim() || !unit.toolArgs || typeof unit.toolArgs !== "object" || Array.isArray(unit.toolArgs)) return false;
  const args = unit.toolArgs as Record<string, unknown>;
  const reference = `{$steps.${publisher.id.trim()}.workProductPath}`;
  return selectedArtifactContracts(unit, tools).some(contract => contract.role === "publication-verify"
    && !!contract.consumerParams?.receipt && args[contract.consumerParams.receipt] === reference);
}
export function reviewPublicationVerificationTopology(units: ReadonlyArray<Record<string, unknown>>, tools: readonly PlanningArtifactTool[] = []):
  Array<{ code: "missing_publication_verify_tool"; severity: "invalid"; message: string }> {
  const dependencies = buildDependencyIndex(units);
  const valid = units.every((publisher, publisherIndex) => !hasPlanArtifactRole(publisher, tools, "publication")
    || units.some((consumer, consumerIndex) => unitDependsOn(dependencies, consumerIndex, publisherIndex)
      && consumesPublicationResult(consumer, publisher, tools)));
  return valid ? [] : [{ code: "missing_publication_verify_tool", severity: "invalid",
    message: "Each publication unit requires a downstream publication-verify tool whose declared artifactContract.consumerParams.receipt argument binds {$steps.<publication-unit-id>.workProductPath}. Use the registered result, not a guessed destination." }];
}

/** Receipt consumers need mechanical QA ancestry; an LLM QA unit cannot issue a tool receipt. */
export function reviewPublicationQaReceiptTopology(units: ReadonlyArray<Record<string, unknown>>, tools: readonly PlanningArtifactTool[] = []):
  Array<{ code: "missing_publication_qa_receipt_tool"; severity: "invalid"; message: string }> {
  // Preserve catalogs without mechanical QA capability (including synthetic fixtures).
  const companyHasQaTool = tools.some(tool => hasPlanArtifactRole({ toolName: tool.name }, [tool], "qa"));
  if (!companyHasQaTool) return [];
  const dependencies = buildDependencyIndex(units);
  const valid = units.every((publisher, publisherIndex) => !selectedArtifactContracts(publisher, tools)
    .some(contract => contract.role === "publication" && Boolean(contract.consumerParams?.receipt))
    || units.some((qaUnit, qaIndex) => unitDependsOn(dependencies, publisherIndex, qaIndex)
      && hasPlanArtifactRole(qaUnit, tools, "qa")));
  return valid ? [] : [{ code: "missing_publication_qa_receipt_tool", severity: "invalid",
    message: "Each publication tool declaring artifactContract.consumerParams.receipt requires an upstream mechanical QA tool (artifactContract.role === \"qa\") producing toolArtifactReceipt. Add that tool to the publication unit's dependencies; an LLM QA step alone cannot produce the required receipt." }];
}

function nonEmptyStringArg(args: Record<string, unknown>, key: string | undefined): boolean {
  return typeof key === "string" && key.length > 0 && typeof args[key] === "string" && (args[key] as string).trim().length > 0;
}

/** Mechanical QA tool units must bind valid inputParams (content+assetsDir or html+bundleManifest). */
export function reviewQaToolInputContract(units: ReadonlyArray<Record<string, unknown>>, tools: readonly PlanningArtifactTool[] = []):
  Array<{ code: "invalid_qa_tool_input_contract"; severity: "invalid"; message: string }> {
  for (const unit of units) {
    if (!unit.toolArgs || typeof unit.toolArgs !== "object" || Array.isArray(unit.toolArgs)) continue;
    const args = unit.toolArgs as Record<string, unknown>;
    for (const contract of selectedArtifactContracts(unit, tools)) {
      if (contract.role !== "qa") continue;
      const names = contract.inputParams;
      const contentName = names.content ?? "content", htmlName = names.html ?? "html", manifestName = names.manifest ?? "manifest", assetsName = names.assetsDir;
      const contentSpec = assetsName ? `${contentName} + ${assetsName}` : contentName;
      const hasContent = nonEmptyStringArg(args, names.content);
      const hasHtml = nonEmptyStringArg(args, names.html);
      if (hasContent && hasHtml) {
        return [{ code: "invalid_qa_tool_input_contract", severity: "invalid",
          message: `QA tool unit cannot pass both ${htmlName} and ${contentName} inputs; pass ${contentSpec} (preferred) or ${htmlName} + declared ${manifestName}.` }];
      }
      if (hasHtml) {
        const hasManifest = Boolean(contract.bundleManifest) && nonEmptyStringArg(args, names.manifest);
        if (!hasManifest) {
          return [{ code: "invalid_qa_tool_input_contract", severity: "invalid",
            message: `QA tool unit passed ${htmlName} input without its declared ${manifestName} argument; pass ${contentSpec} (preferred) or bind both ${htmlName} and ${manifestName}.` }];
        }
      } else if (hasContent && names.assetsDir && !nonEmptyStringArg(args, names.assetsDir)) {
        return [{ code: "invalid_qa_tool_input_contract", severity: "invalid",
          message: `QA tool unit passed ${contentName} input without its required ${assetsName} argument.` }];
      }
    }
  }
  return [];
}
