import path from "node:path";
import type { Db } from "@paperclipai/db";
import { issues, issueWorkProducts } from "@paperclipai/db";
import { and, eq, ne } from "drizzle-orm";
import { conflict, unprocessable } from "../../errors.js";
import { toIssueWorkProduct, workProductService } from "../work-products.js";
import type { PinnedProducerSealFile } from "../work-products/producer-seal.js";
import { canonicalLocalArtifactTitle, reconcileExistingLocalArtifactTitle } from "./local-artifact-title.js";

type IssueRow = typeof issues.$inferSelect;

export type WorkflowApiIssue = Pick<
  IssueRow,
  "id" | "companyId" | "missionId" | "projectId" | "originKind" | "title" | "startedAt" | "status"
>;

export type WorkflowApiActor = {
  readonly actorType: "agent" | "user";
  readonly actorId: string;
  readonly agentId: string | null;
  readonly runId: string | null;
};

export type WorkflowApiDelegation = {
  readonly kind: "mission_owner_unblock_source";
  readonly issueId: string;
  readonly identifier: string | null;
};

export type WorkflowLocalArtifactRegister = {
  readonly path: string;
  readonly title?: string;
  readonly type: "artifact" | "document";
  readonly summary?: string | null;
  // preview_url 과 동일 — 생략 해석은 createForIssue 가 수행한다.
  readonly isPrimary?: boolean;
};

export type WorkflowLocalArtifactRegistrationChannel = "workflow_api" | "workflow_step_closeout";

// [하드닝 2단계 2b] 문서(type=document) 자리에 이미지가 앉는 것을 막는 확장자 블랙리스트.
//   판별은 path 확장자 기반만(대소문자 무시) — MIME 스니핑 없이 단순·결정적으로.
const DOCUMENT_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic"]);

function documentImageExtensionOf(artifactPath: string): string | null {
  const ext = path.extname(artifactPath).slice(1).toLowerCase();
  return ext && DOCUMENT_IMAGE_EXTENSIONS.has(ext) ? ext : null;
}

export function canonicalWorkflowLocalArtifactPath(value: string): string {
  const trimmed = value.trim().normalize("NFC");
  if (!path.isAbsolute(trimmed)) return trimmed;
  return path.resolve(trimmed).normalize("NFC");
}

export function workflowDelegationMetadata(delegation: WorkflowApiDelegation | null | undefined) {
  if (!delegation) return {};
  return {
    delegatedWorkflowApi: delegation.kind,
    registeredVia: "owner_unblock",
    delegatedFromIssueId: delegation.issueId,
    delegatedFromIssueIdentifier: delegation.identifier,
  };
}

async function findExistingWorkflowArtifact(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly artifactPath: string;
}) {
  const rows = await input.db
    .select()
    .from(issueWorkProducts)
    .where(and(
      eq(issueWorkProducts.companyId, input.issue.companyId),
      eq(issueWorkProducts.issueId, input.issue.id),
      eq(issueWorkProducts.provider, "local_file"),
      ne(issueWorkProducts.status, "archived"),
    ));
  const row = rows.find((candidate) => candidate.externalId
    && canonicalWorkflowLocalArtifactPath(candidate.externalId) === input.artifactPath) ?? null;
  return row ? toIssueWorkProduct(row) : null;
}

/** Transaction-safe local artifact writer. Callers own path admission and any post-write workflow sync. */
export async function writeWorkflowLocalArtifact(input: {
  readonly db: Db;
  readonly issue: WorkflowApiIssue;
  readonly actor: WorkflowApiActor;
  readonly data: WorkflowLocalArtifactRegister;
  readonly delegation?: WorkflowApiDelegation | null;
  readonly registeredVia?: WorkflowLocalArtifactRegistrationChannel;
  readonly metadata?: Record<string, unknown>;
  readonly pinnedFile?: PinnedProducerSealFile;
}) {
  const artifactPath = canonicalWorkflowLocalArtifactPath(input.data.path);
  if (!path.isAbsolute(artifactPath)) {
    throw unprocessable("Workflow artifact path must be an absolute local path");
  }
  const registeredVia = input.registeredVia ?? "workflow_api";
  const stamp = {
    path: artifactPath,
    ...(input.metadata ?? {}),
    registeredVia,
    registeredByRunId: input.actor.runId,
    ...workflowDelegationMetadata(input.delegation),
  };
  const existing = await findExistingWorkflowArtifact({ db: input.db, issue: input.issue, artifactPath });
  if (existing) {
    // [same-path rework restamp] in-place rework re-registers the same path; the heartbeat must prove
    //   the current attempt and becomes the producer of record (fail closed, same checks as create).
    const restamped = input.actor.runId
      ? await workProductService(input.db).restampProducer(existing.id, input.actor.runId, {
        ...stamp,
        // Clear prior delegation markers; the current registration's delegation (if any) replaces them.
        delegatedWorkflowApi: null,
        delegatedFromIssueId: null,
        delegatedFromIssueIdentifier: null,
        ...workflowDelegationMetadata(input.delegation),
      }, input.delegation, input.pinnedFile)
      : existing;
    if (!restamped) throw conflict("workproduct_restamp_target_missing", { workProductId: existing.id });
    return { product: await reconcileExistingLocalArtifactTitle(input.db, restamped, artifactPath), existed: true };
  }

  // [하드닝 2단계 2b] 신규 등록만 대상 — 같은 경로 restamp(위 분기)는 기존 산출물 재봉인이므로 차단하지 않는다.
  if (input.data.type === "document") {
    const imageExt = documentImageExtensionOf(artifactPath);
    if (imageExt) {
      throw unprocessable("workproduct_document_image_extension_rejected", { path: artifactPath, extension: imageExt });
    }
  }

  const product = await workProductService(input.db).createForIssue(input.issue.id, input.issue.companyId, {
    projectId: input.issue.projectId ?? null,
    executionWorkspaceId: null,
    runtimeServiceId: null,
    type: input.data.type,
    provider: "local_file",
    externalId: artifactPath,
    title: canonicalLocalArtifactTitle(artifactPath),
    url: null,
    status: "active",
    reviewState: "none",
    isPrimary: input.data.isPrimary,
    healthStatus: "unknown",
    summary: input.data.summary ?? null,
    metadata: stamp,
    createdByRunId: input.actor.runId,
  }, input.delegation, input.pinnedFile);
  if (!product) {
    throw unprocessable("Workflow artifact path must point to an existing local file");
  }
  return { product, existed: false };
}
