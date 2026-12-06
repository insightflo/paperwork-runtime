import { and, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { createCompanyWorkProductStorageService } from "../company-work-product-storage.js";
import { secretService } from "../secrets.js";
import type { CoreWorkflowToolExecutionResult } from "./core-tool-executor.js";
import {
  mirrorWorkflowArtifactToCompanyStorage,
  type WorkflowArtifactMirrorDeps,
} from "./artifact-mirror.js";
import { executeHttpWorkflowTool } from "./http-tool-adapter.js";
import { executeMcpWorkflowTool } from "./mcp-tool-adapter.js";
import { resolveWorkflowRunStepOutputDir } from "./remote-tool-context.js";
import { isPathInsideOrEqual } from "../work-products/output-paths.js";
import type { RuntimeExecutionLifecycle, RuntimeExecutionScope } from "../runtime-execution-lifecycle.js";
import {
  buildCheckpointEvidenceEnvelope,
  redactEvidenceString,
} from "./checkpoint-evidence.js";
import { readCollectTargetContract } from "./collect-target-fallback.js";
import { isCheckpointModelEnabledForMission } from "./checkpoint-model-flag.js";
import { validateCollectTargetUrl } from "./decision-gate-plugin.js";

export type CoreWorkflowToolRemoteDeps = {
  fetchImpl?: typeof fetch;
  executeHttp?: typeof executeHttpWorkflowTool;
  executeMcp?: typeof executeMcpWorkflowTool;
  callbackBaseUrl?: string;
  resolveSecretValue?: (
    companyId: string,
    secretId: string,
    version: number | "latest",
  ) => Promise<string>;
  artifactMirrorDeps?: Omit<WorkflowArtifactMirrorDeps, "resolveSecretValue">;
};

function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function artifactPathFromResult(
  adapterConfig: unknown,
  result: CoreWorkflowToolExecutionResult,
): string | null {
  const response = readObject(readObject(adapterConfig).response);
  const field = typeof response.artifactPathResultField === "string"
    ? response.artifactPathResultField.trim()
    : "";
  const artifactPath = field ? readObject(result.body.data)[field] : null;
  return typeof artifactPath === "string" && artifactPath.trim() ? artifactPath.trim() : null;
}

function httpTargetUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function collectPrecheckTarget(parameters: unknown): { url: string; inputField: string } | null {
  const contract = readCollectTargetContract(parameters);
  if (contract) return { url: contract.primaryUrl, inputField: contract.inputField };
  const object = readObject(parameters);
  for (const key of ["url", "targetUrl", "target_url", "serviceUrl", "service_url"]) {
    const url = httpTargetUrl(object[key]);
    if (url) return { url, inputField: key };
  }
  return null;
}

async function loadGateBExecutionState(
  db: Db,
  companyId: string,
  workflowRunId: string | null | undefined,
  stepId: string | null | undefined,
) {
  if (!workflowRunId) return null;
  const [run] = await db.select({
    missionId: workflowRuns.missionId,
    status: workflowRuns.status,
  }).from(workflowRuns).where(and(
    eq(workflowRuns.id, workflowRunId),
    eq(workflowRuns.companyId, companyId),
  )).limit(1);
  if (!run?.missionId || !isCheckpointModelEnabledForMission(run.missionId)) return null;
  const [stepRun] = stepId
    ? await db.select({
      id: workflowStepRuns.id,
      status: workflowStepRuns.status,
      executionGeneration: workflowStepRuns.executionGeneration,
      retryCount: workflowStepRuns.retryCount,
    }).from(workflowStepRuns).where(and(
      eq(workflowStepRuns.workflowRunId, workflowRunId),
      eq(workflowStepRuns.stepId, stepId),
    )).limit(1)
    : [null];
  return { run, stepRun: stepRun ?? null };
}

export async function executeRemoteWorkflowTool(input: {
  db: Db;
  companyId: string;
  toolId: string;
  toolName: string;
  parameters: unknown;
  requestId: string;
  workflowRunId?: string | null;
  stepId?: string | null;
  runtimeScope?: RuntimeExecutionScope | null;
  runtimeLifecycle?: RuntimeExecutionLifecycle;
  adapterType: string;
  adapterConfig: unknown;
  remoteDeps?: CoreWorkflowToolRemoteDeps;
}): Promise<CoreWorkflowToolExecutionResult | null> {
  if (input.adapterType !== "http" && input.adapterType !== "mcp") return null;

  const stepOutputDir = await resolveWorkflowRunStepOutputDir(input.db, input);
  const resolveSecretValue = input.remoteDeps?.resolveSecretValue
    ?? secretService(input.db).resolveSecretValue;
  const adapterInput = {
    companyId: input.companyId,
    toolName: input.toolName,
    parameters: input.parameters,
    requestId: input.requestId,
    stepOutputDir,
    adapterConfig: readObject(input.adapterConfig),
  };
  const deps = {
    fetchImpl: input.remoteDeps?.fetchImpl,
    resolveSecretValue,
    progress: { db: input.db, toolId: input.toolId, workflowRunId: input.workflowRunId,
      stepId: input.stepId, callbackBaseUrl: input.remoteDeps?.callbackBaseUrl },
  };

  if (input.adapterType === "http") {
    const gateBState = await loadGateBExecutionState(
      input.db,
      input.companyId,
      input.workflowRunId,
      input.stepId,
    );
    const target = gateBState ? collectPrecheckTarget(input.parameters) : null;
    if (gateBState && target) {
      const precheck = await validateCollectTargetUrl({
        url: target.url,
        ...(input.remoteDeps?.fetchImpl ? { fetchFn: input.remoteDeps.fetchImpl } : {}),
      });
      if (!precheck.ok) {
        const reasonCode = "collect_url_precheck_failed";
        const evidence = buildCheckpointEvidenceEnvelope({
          toolResult: { data: { checks: [{
            id: "gate-b-collect-url",
            ok: false,
            detail: `${precheck.method}:${precheck.reason}${precheck.status === null ? "" : `:${precheck.status}`}`,
          }] } },
          error: {
            code: reasonCode,
            message: `Gate B collect target precheck failed for input "${target.inputField}": ${precheck.reason}`,
            category: "collect_source",
          },
          state: {
            companyId: input.companyId,
            missionId: gateBState.run.missionId,
            workflowRunId: input.workflowRunId ?? "",
            workflowStepRunId: gateBState.stepRun?.id ?? "",
            stepId: input.stepId ?? "",
            runStatus: gateBState.run.status,
            stepStatus: gateBState.stepRun?.status ?? "unknown",
            executionGeneration: gateBState.stepRun?.executionGeneration ?? null,
          },
          attempts: {
            retryCount: gateBState.stepRun?.retryCount ?? 0,
            priorOutcomes: [],
          },
          actions: {
            continue: { eligible: false, reason: "collect target URL failed deterministic pre-validation" },
            rerun_step: { eligible: false, reason: "rerun requires an operator-approved corrected target" },
          },
        });
        return {
          status: 422,
          body: {
            tool: input.toolName,
            source: "core",
            error: `${reasonCode}: ${precheck.reason}`,
            data: {
              reasonCode,
              failure: { schemaVersion: 1, code: "input_contract", retryability: "permanent" },
              checkpointPause: {
                schemaVersion: "workflow.checkpoint-pause.v1",
                reasonCode,
                requestedRunStatus: "checkpoint_paused",
                reviewGate: "A",
                targetUrl: redactEvidenceString(target.url),
                inputField: target.inputField,
                precheck: {
                  ...precheck,
                  ...(precheck.finalUrl ? { finalUrl: redactEvidenceString(precheck.finalUrl) } : {}),
                },
                evidence,
              },
            },
          },
        };
      }
    }
  }

  const result = input.adapterType === "http"
    ? (input.remoteDeps?.executeHttp ?? executeHttpWorkflowTool)(adapterInput, {
      ...deps, runtimeScope: input.runtimeScope, runtimeLifecycle: input.runtimeLifecycle,
    })
    : (input.remoteDeps?.executeMcp ?? executeMcpWorkflowTool)(adapterInput, deps);
  const adapterResult = await result;
  if (adapterResult.deferredBeforeStart) return adapterResult;
  const artifactPath = adapterResult.status === 200 && stepOutputDir
    ? artifactPathFromResult(input.adapterConfig, adapterResult)
    : null;
  if (!artifactPath || !stepOutputDir) return adapterResult;
  if (!isPathInsideOrEqual(artifactPath, stepOutputDir)) {
    return {
      status: 500,
      body: {
        tool: input.toolName,
        source: "core",
        error: `Workflow tool "${input.toolName}" returned an artifact outside its assigned output directory`,
      },
    };
  }

  try {
    const storage = await createCompanyWorkProductStorageService(input.db).get(input.companyId);
    await mirrorWorkflowArtifactToCompanyStorage(
      storage,
      {
        companyId: input.companyId,
        workflowRunId: input.workflowRunId,
        stepId: input.stepId,
        stepOutputDir,
        artifactPath,
      },
      {
        resolveSecretValue,
        ...(input.remoteDeps?.artifactMirrorDeps ?? {}),
      },
    );
  } catch {
    return {
      status: 500,
      body: {
        tool: input.toolName,
        source: "core",
        error: `Workflow tool "${input.toolName}" could not mirror the response artifact to configured work-product storage`,
      },
    };
  }

  return { ...adapterResult, artifactPath };
}
