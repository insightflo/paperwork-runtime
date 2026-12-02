import { stat } from "node:fs/promises";
import path from "node:path";
import { registerExactArtifact } from "./exact-artifact-registration.js";
import type { ExactProducer } from "./exact-artifact-validation.js";
import type { Db } from "@paperclipai/db";
import { workflowStepRuns } from "@paperclipai/db";
import type { WorkflowArtifactRegister } from "@paperclipai/shared/validators/workflow-agent-api";
import { and, desc, eq, inArray } from "drizzle-orm";
import { conflict, unprocessable } from "../../errors.js";
import { createCompanyWorkProductStorageService } from "../company-work-product-storage.js";
import { secretService } from "../secrets.js";
import { workProductService } from "../work-products.js";
import {
  assertWorkflowArtifactPath,
  registerWorkflowArtifact,
  type WorkflowApiActor,
  type WorkflowApiDelegation,
  type WorkflowApiIssue,
} from "./agent-api.js";
import { canonicalWorkflowLocalArtifactPath } from "./local-artifact-registration.js";
import {
  mirrorRegisteredWorkflowArtifactToCompanyStorage,
  type WorkflowArtifactMirrorDeps,
} from "./artifact-mirror.js";

export async function registerWorkflowArtifactWithStorage(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly actor: WorkflowApiActor;
  readonly data: WorkflowArtifactRegister;
  readonly delegation?: WorkflowApiDelegation | null;
  readonly artifactMirrorDeps?: WorkflowArtifactMirrorDeps;
  readonly exactProducer?: ExactProducer;
}) {
  if (input.exactProducer !== undefined) return registerExactArtifact({ ...input, exactProducer: input.exactProducer });
  if (!("path" in input.data)) return registerWorkflowArtifact(input);

  const artifactPath = canonicalWorkflowLocalArtifactPath(input.data.path);
  if (!path.isAbsolute(artifactPath)) {
    throw unprocessable("Workflow artifact path must be an absolute local path");
  }
  let registrationInput = input;
  if (!input.actor.runId && input.actor.actorType === "user") {
    const activeStep = await input.db
      .select({ dispatchOwnerHeartbeatRunId: workflowStepRuns.dispatchOwnerHeartbeatRunId })
      .from(workflowStepRuns)
      .where(and(
        eq(workflowStepRuns.issueId, input.issue.id),
        inArray(workflowStepRuns.status, ["pending", "running"]),
      ))
      .orderBy(desc(workflowStepRuns.startedAt))
      .limit(1)
      .then((rows) => rows[0] ?? null);
    const checkoutRunId = (input.issue as WorkflowApiIssue & { checkoutRunId?: string | null }).checkoutRunId ?? null;
    const producerRunId = activeStep?.dispatchOwnerHeartbeatRunId ?? checkoutRunId;
    if (!activeStep || !producerRunId || (activeStep.dispatchOwnerHeartbeatRunId
      && checkoutRunId && activeStep.dispatchOwnerHeartbeatRunId !== checkoutRunId)) {
      throw conflict("workproduct_board_producer_unavailable", { issueId: input.issue.id });
    }
    registrationInput = {
      ...input,
      actor: { ...input.actor, runId: producerRunId },
    };
  }

  const storage = await createCompanyWorkProductStorageService(input.db).get(input.issue.companyId);
  if (storage.provider === "local_disk") return registerWorkflowArtifact(registrationInput);

  const artifactStat = await stat(artifactPath).catch(() => null);
  if (!artifactStat?.isFile()) {
    throw unprocessable("Workflow artifact path must point to an existing local file");
  }
  await assertWorkflowArtifactPath({
    db: input.db,
    issue: input.issue,
    artifactPath,
    delegation: input.delegation,
  });
  const stepRun = await input.db
    .select({ workflowRunId: workflowStepRuns.workflowRunId, stepId: workflowStepRuns.stepId })
    .from(workflowStepRuns)
    .where(eq(workflowStepRuns.issueId, input.issue.id))
    .orderBy(desc(workflowStepRuns.startedAt), desc(workflowStepRuns.completedAt))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  const storageMirror = await mirrorRegisteredWorkflowArtifactToCompanyStorage(
    storage,
    {
      companyId: input.issue.companyId,
      workflowRunId: stepRun?.workflowRunId ?? null,
      stepId: stepRun?.stepId ?? null,
      artifactPath,
    },
    input.artifactMirrorDeps ?? { resolveSecretValue: secretService(input.db).resolveSecretValue },
  );

  const product = await registerWorkflowArtifact(registrationInput);
  if (!storageMirror) return product;
  return await workProductService(input.db).update(product.id, {
    metadata: { ...(product.metadata ?? {}), storageMirror },
  }) ?? product;
}
