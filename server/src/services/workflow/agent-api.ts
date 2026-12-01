import path from "node:path";
import type { Db } from "@paperclipai/db";
import { issues, issueWorkProducts } from "@paperclipai/db";
import { and, eq, ne } from "drizzle-orm";
import type {
  WorkflowArtifactRegister,
  WorkflowIssueComplete,
} from "@paperclipai/shared/validators/workflow-agent-api";
import { notFound, unprocessable } from "../../errors.js";
import { issueService } from "../issues.js";
import { toIssueWorkProduct, workProductService } from "../work-products.js";
import { isPathInsideOrEqual, resolveMissionWorkProductPaths } from "../work-products/output-paths.js";
import { workflowService } from "./engine.js";
import {
  canonicalWorkflowLocalArtifactPath,
  writeWorkflowLocalArtifact,
  workflowDelegationMetadata,
  type WorkflowApiActor,
  type WorkflowApiDelegation,
  type WorkflowApiIssue,
} from "./local-artifact-registration.js";
export type { WorkflowApiActor, WorkflowApiDelegation, WorkflowApiIssue } from "./local-artifact-registration.js";
export { submitWorkflowVerdict } from "./agent-verdict-api.js";
import { assertQualityStepCompletionAllowed } from "../quality/evaluation-candidates.js";
import { publicationPreviewProvider } from "./publication-preview-contract.js";
import { assertReworkCompletionReady } from "./rework-completion-restamp.js";
export { isWorkflowReworkRun, runMadeObservableProgress } from "./rework-completion-restamp.js";

type WorkflowPreviewUrlRegister = {
  readonly type: "preview_url";
  readonly url: string;
  readonly title?: string;
  readonly externalId?: string;
  readonly expectedTitle?: string;
  readonly contentMarker?: string;
  readonly marker?: string;
  readonly topic?: string;
  readonly summary?: string | null;
  // [생략 등록 보호] 스키마 default 제거에 따라 생략(undecided) 상태를 그대로 전달한다.
  //   생략 시 대표 유지/첫 등록 대표 해석은 createForIssue 가 수행한다.
  readonly isPrimary?: boolean;
};

function isPreviewUrlRegister(data: WorkflowArtifactRegister): data is WorkflowPreviewUrlRegister {
  return data.type === "preview_url";
}

function parsePreviewUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw unprocessable("Workflow preview_url must use an HTTP(S) URL");
  }
  return url;
}

function previewUrlTitle(input: WorkflowPreviewUrlRegister, url: URL) {
  return input.title?.trim() || path.basename(url.pathname) || url.hostname;
}

function previewUrlMetadata(input: WorkflowPreviewUrlRegister, runId: string | null, delegation?: WorkflowApiDelegation | null) {
  return {
    registeredVia: "workflow_api",
    registeredByRunId: runId,
    ...workflowDelegationMetadata(delegation),
    deliveryReadback: { required: true, source: "workflow_preview_url" },
    ...(input.expectedTitle ? { expectedTitle: input.expectedTitle } : {}),
    ...(input.contentMarker ? { contentMarker: input.contentMarker } : {}),
    ...(input.marker ? { marker: input.marker } : {}),
    ...(input.topic ? { topic: input.topic } : {}),
  };
}

async function findExistingWorkflowPreviewUrl(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly url: string;
}) {
  const row = await input.db
    .select()
    .from(issueWorkProducts)
    .where(and(
      eq(issueWorkProducts.companyId, input.issue.companyId),
      eq(issueWorkProducts.issueId, input.issue.id),
      eq(issueWorkProducts.type, "preview_url"),
      eq(issueWorkProducts.url, input.url),
      ne(issueWorkProducts.status, "archived"),
    ))
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return row ? toIssueWorkProduct(row) : null;
}

export async function assertWorkflowArtifactPath(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly artifactPath: string;
  readonly delegation?: WorkflowApiDelegation | null;
}) {
  if (input.delegation?.kind === "mission_owner_unblock_source") return;
  const paths = await resolveMissionWorkProductPaths(input.db, {
    companyId: input.issue.companyId,
    projectId: input.issue.projectId,
    missionId: input.issue.missionId,
  });
  if (!paths) return;
  if (!isPathInsideOrEqual(input.artifactPath, paths.missionOutputDir)) {
    throw unprocessable("Workflow artifact path must be inside this mission's workProduct output directory");
  }
}

export async function registerWorkflowArtifact(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly actor: WorkflowApiActor;
  readonly data: WorkflowArtifactRegister;
  readonly delegation?: WorkflowApiDelegation | null;
}) {
  if (isPreviewUrlRegister(input.data)) {
    const url = parsePreviewUrl(input.data.url);
    const existing = await findExistingWorkflowPreviewUrl({ db: input.db, issue: input.issue, url: url.toString() });
    if (existing) return existing;

    const product = await workProductService(input.db).createForIssue(input.issue.id, input.issue.companyId, {
      projectId: input.issue.projectId ?? null,
      executionWorkspaceId: null,
      runtimeServiceId: null,
      type: "preview_url",
      provider: await publicationPreviewProvider(input.db, input.issue),
      externalId: input.data.externalId ?? url.toString(),
      title: previewUrlTitle(input.data, url),
      url: url.toString(),
      status: "active",
      reviewState: "none",
      isPrimary: input.data.isPrimary,
      healthStatus: "unknown",
      summary: input.data.summary ?? null,
      metadata: previewUrlMetadata(input.data, input.actor.runId, input.delegation),
      createdByRunId: input.actor.runId,
    }, input.delegation);
    if (!product) throw unprocessable("Workflow preview_url workProduct could not be registered");
    await workflowService.syncRunStatusForIssue(input.db, input.issue.id, "workflow_agent_api");
    return product;
  }

  if (!("path" in input.data)) {
    throw unprocessable("Workflow artifact registration requires a path or preview_url");
  }
  const artifactPath = canonicalWorkflowLocalArtifactPath(input.data.path);
  if (!path.isAbsolute(artifactPath)) {
    throw unprocessable("Workflow artifact path must be an absolute local path");
  }
  await assertWorkflowArtifactPath({
    db: input.db,
    issue: input.issue,
    artifactPath,
    delegation: input.delegation,
  });
  const write = await writeWorkflowLocalArtifact({
    db: input.db,
    issue: input.issue,
    actor: input.actor,
    data: { ...input.data, path: artifactPath },
    delegation: input.delegation,
    registeredVia: "workflow_api",
  });
  if (!write.existed) await workflowService.syncRunStatusForIssue(input.db, input.issue.id, "workflow_agent_api");
  return write.product;
}

export async function completeWorkflowIssue(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly actor: WorkflowApiActor;
  readonly data: WorkflowIssueComplete;
  readonly deferWorkflowSync?: boolean;
}) {
  // [T6 quality gate] Quality 소유 author/verifier 단계는 전용 구조 근거(저장 후보/판정 영수증) 없이는
  //   generic 완료로 끝낼 수 없다. Quality 소유가 아닌 이슈는 그대로 통과한다.
  await assertQualityStepCompletionAllowed(input.db, { companyId: input.issue.companyId, issueId: input.issue.id });
  // [QA rework closeout guard] rework run이 관측 가능한 진행 없이 complete 시도하면 차단
  //   (producer가 rework 무시하고 complete 하는 GAZ-265 사고 방지). 진행 증거 = 이 run의 artifact 등록/댓글.
  await assertReworkCompletionReady({ db: input.db, companyId: input.issue.companyId,
    issueId: input.issue.id, heartbeatRunId: input.actor.runId });
  // POST /workflow/complete intentionally cannot use writeWorkflowLocalArtifact: its public
  // schema accepts only `comment`, so no artifact path can be admitted or validated here.
  const svc = issueService(input.db);
  const comment = input.data.comment?.trim();
  if (comment) {
    await svc.addComment(input.issue.id, comment, {
      agentId: input.actor.agentId ?? undefined,
      userId: input.actor.actorType === "user" ? input.actor.actorId : undefined,
    });
  }
  // [GAZ 저녁3 4f8cfacb 이중완료] Already-done issue: complete idempotently WITHOUT
  //   re-stamping completedAt/updatedAt. A duplicate completion (queued-wakeup
  //   revival → second workflow/complete) used to move completedAt forward and
  //   permanently invalidate downstream structural-gate producer tokens. The
  //   owning completion route performs one post-finalization run-state sync so a
  //   crash between the first update and that sync heals; it cannot restamp
  //   because the issue row is untouched. Rework reopen-then-complete passes
  //   status !== done and keeps the normal path.
  if (input.issue.status === "done") {
    const [current] = await input.db.select().from(issues).where(eq(issues.id, input.issue.id)).limit(1);
    if (!current) throw notFound("Issue not found");
    if (!input.deferWorkflowSync) {
      await workflowService.syncRunStatusForIssue(input.db, input.issue.id, "workflow_agent_api");
    }
    return current;
  }
  const updated = await svc.update(input.issue.id, {
    status: "done",
    workflowSyncSource: "workflow_agent_api",
  });
  if (!updated) throw notFound("Issue not found");
  if (!input.deferWorkflowSync) {
    await workflowService.syncRunStatusForIssue(input.db, input.issue.id, "workflow_agent_api");
  }
  return updated;
}
