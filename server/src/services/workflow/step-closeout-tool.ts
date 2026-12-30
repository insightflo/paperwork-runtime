import { stat } from "node:fs/promises";
import path from "node:path";
import { issueComments, issues, toolDefinitions, workflowRuns, workflowStepRuns, type Db } from "@paperwork/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { artifactContractSchema } from "@paperwork/shared/validators/artifact-contract";
import { conflict, HttpError, unprocessable } from "../../errors.js";
import { insertActivityRecord } from "../activity-log-records.js";
import { resolveStepRunRequiresWorkProduct } from "../heartbeat-output-validation.js";
import { resolveMissionWorkProductPaths } from "../work-products/output-paths.js";
import type { CoreWorkflowToolExecutionResult } from "./core-tool-executor.js";
import { loadExecutionDefinition } from "./execution-definition.js";
import { completeLinkedWorkflowStepRunsForIssue } from "./issue-step-closeout.js";
import { writeWorkflowLocalArtifact } from "./local-artifact-registration.js";
import { maybeContinueFailedRunForClosedIssue } from "./recovered-step-run-continuation.js";
import {
  CLOSEOUT_ARTIFACT_MAX_BYTES,
  pinCloseoutArtifact,
  type CloseoutArtifactPinningHooks,
  type PinnedCloseoutArtifact,
} from "./step-closeout-artifact-pin.js";
import { hasWorkflowValidationCompletionLedger } from "./validation-verdict-ledger.js";
import { ACTIVE_WORKFLOW_STEP_STATUS_CONDITION } from "./workflow-step-active-clause.js";

const absolutePathError = "step_closeout_artifact_invalid";
export const STEP_CLOSEOUT_ARTIFACT_MAX_BYTES = CLOSEOUT_ARTIFACT_MAX_BYTES;
export const stepCloseoutParamsSchema = z.object({
  issueId: z.string().trim().min(1).optional(),
  status: z.enum(["done", "in_review"]).default("done"),
  comment: z.string().trim().max(32_000).optional(),
  artifactPaths: z.array(z.string().min(1).refine(path.isAbsolute, absolutePathError)).max(16).optional(),
});

type CloseoutTx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type CloseoutIssue = typeof issues.$inferSelect;
type CloseoutStep = typeof workflowStepRuns.$inferSelect;

function invalidArtifact(): never {
  throw unprocessable(absolutePathError);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


async function loadRequiredCloseoutStep(tx: CloseoutTx, companyId: string, issueId: string) {
  const rows = await tx.select({ step: workflowStepRuns, run: workflowRuns }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(
      eq(workflowStepRuns.issueId, issueId),
      eq(workflowRuns.companyId, companyId),
      ACTIVE_WORKFLOW_STEP_STATUS_CONDITION,
    ));
  const required = rows.filter((row) => resolveStepRunRequiresWorkProduct(row.step.metadata) === true);
  if (required.length === 0) return null;
  if (rows.length !== 1 || required.length !== 1) {
    throw conflict("step_closeout_workproduct_linkage_invalid", { issueId, activeStepRunCount: rows.length });
  }
  return rows[0];
}

async function contractFileNamesForStep(tx: CloseoutTx, companyId: string, step: CloseoutStep) {
  const stepMetadata = isRecord(step.metadata) ? step.metadata : {};
  if (stepMetadata.artifactExecution !== undefined) {
    const frozen = artifactContractSchema.safeParse(isRecord(stepMetadata.artifactExecution) ? stepMetadata.artifactExecution.contract : undefined);
    if (!frozen.success) throw conflict("step_closeout_workproduct_linkage_invalid", { stepRunId: step.id, reason: "artifact_contract_invalid" });
    return [frozen.data.resultFileName];
  }
  const definition = await loadExecutionDefinition(tx as unknown as Db, step.workflowRunId, { requireHistorical: false });
  const graphStep = definition.steps.find((candidate) => candidate.id === step.stepId);
  if (!graphStep) {
    throw conflict("step_closeout_workproduct_linkage_invalid", { workflowRunId: step.workflowRunId, stepId: step.stepId });
  }
  const toolNames = [...new Set([graphStep.toolName, ...(graphStep.tools ?? []), ...(graphStep.toolNames ?? [])]
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    .map((name) => name.trim()))];
  const names: string[] = [];
  for (const toolName of toolNames) {
    const [tool] = await tx.select({ adapterConfig: toolDefinitions.adapterConfig }).from(toolDefinitions)
      .where(and(eq(toolDefinitions.companyId, companyId), eq(toolDefinitions.name, toolName))).limit(1);
    const configured = isRecord(tool?.adapterConfig) ? tool.adapterConfig.artifactContract : undefined;
    const parsed = artifactContractSchema.safeParse(configured);
    if (parsed.success && !names.includes(parsed.data.resultFileName)) names.push(parsed.data.resultFileName);
  }
  return names;
}

async function prepareRequiredArtifacts(input: {
  tx: CloseoutTx;
  companyId: string;
  issue: CloseoutIssue;
  step: CloseoutStep;
  missionId: string | null;
  artifactPaths: readonly string[];
  artifactPinningHooks?: CloseoutArtifactPinningHooks;
}): Promise<PinnedCloseoutArtifact[]> {
  const paths = await resolveMissionWorkProductPaths(input.tx, {
    companyId: input.companyId,
    projectId: input.issue.projectId,
    missionId: input.missionId,
    workflowRunId: input.step.workflowRunId,
    stepId: input.step.stepId,
  });
  if (!paths?.stepOutputDir) invalidArtifact();
  const contractFileNames = await contractFileNamesForStep(input.tx, input.companyId, input.step);
  let candidates = [...input.artifactPaths];
  if (candidates.length === 0 && contractFileNames.length === 1) {
    candidates = [path.join(paths.stepOutputDir, contractFileNames[0])];
  }
  if (candidates.length === 0) invalidArtifact();
  const verified: PinnedCloseoutArtifact[] = [];
  try {
    for (const candidate of candidates) {
      verified.push(await pinCloseoutArtifact({
        workspaceRoot: paths.workProductRoot,
        stepOutputDir: paths.stepOutputDir,
        artifactPath: candidate,
        contractFileNames,
      }, input.artifactPinningHooks));
    }
  } catch (error) {
    await Promise.all(verified.map((artifact) => artifact.close().catch(() => undefined)));
    throw error;
  }
  return verified;
}

export async function executeStepCloseoutTool(input: {
  db: Db;
  companyId: string;
  agentId?: string | null;
  heartbeatRunId?: string | null;
  issueId?: string | null;
  toolName: string;
  parameters: unknown;
  artifactPinningHooks?: CloseoutArtifactPinningHooks;
}): Promise<CoreWorkflowToolExecutionResult> {
  const { db, companyId, toolName: tool } = input;
  const agentId = input.agentId?.trim();
  const heartbeatRunId = input.heartbeatRunId?.trim();
  const fail = (status: 403 | 404 | 409 | 422, error: string): CoreWorkflowToolExecutionResult =>
    ({ status, body: { error, tool, source: "core" } });
  if (!agentId || !heartbeatRunId) return fail(403, "step_closeout_identity_required");

  const parsed = stepCloseoutParamsSchema.safeParse(input.parameters);
  if (!parsed.success) {
    return fail(422, parsed.error.issues.every((issue) => issue.message === absolutePathError)
      ? absolutePathError : "invalid_step_closeout_request");
  }
  const { status, comment, artifactPaths = [] } = parsed.data;
  const issueId = parsed.data.issueId ?? input.issueId?.trim();
  if (!issueId) return fail(422, "step_closeout_issue_required");

  const declaredArtifacts: { path: string; sizeBytes: number }[] = [];
  for (const artifactPath of artifactPaths) {
    try {
      const stats = await stat(artifactPath);
      if (!stats.isFile() || stats.size <= 0 || stats.size > STEP_CLOSEOUT_ARTIFACT_MAX_BYTES) return fail(422, absolutePathError);
      declaredArtifacts.push({ path: artifactPath, sizeBytes: stats.size });
    } catch {
      return fail(422, absolutePathError);
    }
  }

  try {
    const closeout = await db.transaction(async (tx): Promise<CoreWorkflowToolExecutionResult> => {
      const issueScope = and(eq(issues.id, issueId), eq(issues.companyId, companyId));
      // Keep the assignee check and the update serialized against reassignment.
      const [issue] = await tx.select().from(issues).where(issueScope).limit(1).for("update");
      if (!issue) return fail(404, "issue_not_found");
      if (issue.assigneeAgentId && issue.assigneeAgentId !== agentId) {
        return fail(403, "issue_assignee_mismatch");
      }

      // [QA closeout verdict gate] a QA validation step must hold an official verdict ledger before
      //   the tool may mark its issue done. Checked before any artifact/comment/status write so the
      //   422 rejection leaves zero persisted side effects (the catch below converts HttpError(422)).
      if (status === "done" && issue.status !== "done") {
        const verdictGate = await hasWorkflowValidationCompletionLedger({ db: tx as unknown as Db, issue });
        if (verdictGate.isCandidate && !verdictGate.satisfied) {
          throw unprocessable("step_closeout_verdict_required");
        }
      }

      let verifiedArtifacts = declaredArtifacts;
      const requiredStep = status === "done" ? await loadRequiredCloseoutStep(tx, companyId, issueId) : null;
      if (requiredStep) {
        const pinnedArtifacts = await prepareRequiredArtifacts({
          tx, companyId, issue, step: requiredStep.step, missionId: requiredStep.run.missionId, artifactPaths,
          artifactPinningHooks: input.artifactPinningHooks,
        });
        verifiedArtifacts = pinnedArtifacts.map(({ path: artifactPath, sizeBytes }) => ({ path: artifactPath, sizeBytes }));
        const openArtifacts = new Set(pinnedArtifacts);
        try {
          for (const artifact of pinnedArtifacts) {
            try {
              const write = await writeWorkflowLocalArtifact({
                db: tx as unknown as Db,
                issue,
                actor: { actorType: "agent", actorId: agentId, agentId, runId: heartbeatRunId },
                data: { path: artifact.path, type: "artifact" },
                registeredVia: "workflow_step_closeout",
                pinnedFile: artifact.sealFile,
              });
              await insertActivityRecord(tx as unknown as Db, {
                companyId,
                actorType: "agent",
                actorId: agentId,
                agentId,
                runId: heartbeatRunId,
                action: "issue.workflow_artifact_registered",
                entityType: "issue",
                entityId: issue.id,
                details: {
                  identifier: issue.identifier,
                  workProductId: write.product.id,
                  type: write.product.type,
                  ...(write.product.metadata?.path ? { path: write.product.metadata.path } : {}),
                },
              });
            } finally {
              openArtifacts.delete(artifact);
              await artifact.close();
            }
          }
        } finally {
          await Promise.all([...openArtifacts].map((artifact) => artifact.close().catch(() => undefined)));
        }
      }

      const now = new Date();
      let commentId: string | null = null;
      if (comment !== undefined) {
        const [inserted] = await tx.insert(issueComments)
          .values({ companyId, issueId, authorAgentId: agentId, body: comment })
          .returning({ id: issueComments.id });
        commentId = inserted.id;
      }
      await tx.update(issues).set({ status, updatedAt: now, ...(status === "done" ? { completedAt: now } : {}) })
        .where(issueScope);
      const completedStepRunIds = status === "done"
        ? await completeLinkedWorkflowStepRunsForIssue({
            db: tx, issueId, completedAt: now, source: "workflow_issue_closeout", heartbeatRunId,
          })
        : [];
      const result = { issueId, status, commentId, verifiedArtifacts, completedStepRunIds };
      return { status: 200, body: { content: JSON.stringify(result), data: result, tool, source: "core" } };
    });
    if (closeout.status === 200 && status === "done") {
      await maybeContinueFailedRunForClosedIssue(db, issueId, "workflow_issue_closeout");
    }
    return closeout;
  } catch (error) {
    if (error instanceof HttpError && (error.status === 409 || error.status === 422)) {
      return fail(error.status, error.message);
    }
    throw error;
  }
}
